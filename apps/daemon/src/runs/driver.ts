import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
    autopilotPermissionTier,
    deniedClaudeTools,
    deniedToolNames,
    isTerminalAutomationRunState,
    isTerminalRunStatus,
    mergeContextPolicy,
    STOPPED_TOOL,
    STOPPED_TOOL_MESSAGE,
} from '@clowdy/protocol';

import { actorKey, actorOfOwner, getChatOwner, getRunOwner, isWorkspaceVisible } from '../actor';
import { messageWithFiles } from '../attachments/message';
import { buildPromptAutomation } from '../automations/prompts';
import { cachedMemoryIndex, memoryTargets, readMemoryIndex } from '../backend/worker/memory';
import { refreshSpaceSettings } from '../backend/worker/settings';
import {
    getDelegationSnapshot,
    readBrowserEnabled,
    readClowdyWorkflowsEnabled,
    readGitAutoSync,
} from '../db/appSettings';
import { getAttachment } from '../db/attachments';
import { automationBlocksAutoPush, getAutomationRun } from '../db/automationRuns';
import { getChat } from '../db/chats';
import { findQuestion, lastSessionHandoffSeq, listItems, listPendingQuestionAnswers, nextSeq } from '../db/items';
import { getRun, getRunStatus, getRunWork, listActiveRuns, listRunsWithProcess, setRunWork } from '../db/runs';
import { getWorkflowCall, getWorkflowRun } from '../db/workflowRuns';
import { getWorkspace, listWorkspacesOfProject } from '../db/workspaces';
import { gitLine } from '../domain/git';
import { appendItem, forgetRewindPoints, markRewindPoint, updateItem } from '../domain/items';
import { workingFolder } from '../domain/places';
import { isBeingRemoved } from '../domain/workspaceRemoval';
import {
    canNameBranch,
    needsPreparing,
    ownsWorktree,
    placeOf,
    prepareWorkspace,
    samePlace,
} from '../domain/workspaces';
import { GIT_ATTRIBUTION_SETTING } from '../engine/acp/catalog';
import { COMPACT_TOOL } from '../engine/acp/mapper-core';
import { hasOpenWorkPlanSteps } from '../engine/acp/work-plan';
import { conflict, EngineFailure, errorMessage } from '../errors';
import { isBelow } from '../fs/paths';
import { TurnSnapshots, type TurnTrees } from '../git/snapshot';
import { assistantPresentation } from './assistant-presentation';
import { conversationRecord, sessionHandoffRecord } from './history';
import { backoffDelay, engineName, formatMoment, parseLimit, sleep } from './limits';
import { memoryExecutionOf, memoryRoleOf } from './memory-tools';
import { NativeAgents } from './native';
import { describeProcess, killSurvivor, mayBeSameProcess } from './processes';
import {
    authorNote,
    autopilotPolicyChanged,
    autopilotPolicyKey,
    backgroundEndedMessage,
    backgroundNote,
    backgroundStoppedMessage,
    CONTINUE_MESSAGE,
    computerUsePrompt,
    FORKED_THREAD_ASSIGNMENT,
    longBackgroundCommandsMessage,
    lostBackgroundMessage,
    memoryPrompt,
    openWorkPlanMessage,
    PROVIDER_ATTRIBUTION_OFF,
    PROVIDER_ATTRIBUTION_ON,
    PULL_REQUEST_ATTRIBUTION_TURN,
    skillAvailable,
    skillPrompt,
    stripOpenWorkPlanMessage,
    systemPrompt,
    withoutEntryLine,
} from './prompts';
import { roleCatalog } from './roles';
import { formatAutoAnswerNote } from './service';
import { MOVED_SESSION_PREFIX, PROMOTED_SESSION_PREFIX, sessionReconstructionPrefix } from './sessionReconstruction';
import { lastTurnText } from './threads';
import { sessionTitle } from './titles';
import { isQuestionTool } from './tools';
import { BACKGROUND_REASON, STOPPED_TO_SEND_REASON } from './transitions';
import { TurnWriter, UNFINISHED_TOOL } from './writer';

import type {
    BackgroundItem,
    Chat,
    ChatMode,
    ChatWorkspace,
    ContextPolicyRecord,
    ContextRecord,
    EngineId,
    McpServerConfig,
    Project,
    Run,
    RunContext,
    WorkPlan,
} from '@clowdy/protocol';
import type { AttachmentsService } from '../attachments/service';
import type { Config } from '../config';
import type { RunWork, ToldPolicy } from '../db/runs';
import type { AgentRegistry } from '../engine/acp/registry';
import type {
    EngineEvent,
    EngineRegistry,
    EngineSession,
    LatePromptSuggestion,
    RoleContextChoice,
    ToolDefinition,
} from '../engine/types';
import type { GitNetwork } from '../github/gitTransport';
import type { McpService } from '../mcp/service';
import type { Store } from '../store';
import type { LimitSignal } from './limits';
import type { PromptChat, PromptWorkspace } from './prompts';
import type { RunService } from './service';
import type { AskQuestionPayload } from './tool-kit';

/** A run that fails this many times in a row on passing engine errors (overload, rate limit) is failed for good. */
const MAX_TRANSIENT_FAILURES = 4;

export interface DriverDeps {
    beforeLaunch?: (runId: string) => void;
    store: Store;
    /** The transport of the base's fetch when a worktree is made (`prepareWorkspace`); without it a GitHub.com remote is not fetched. */
    gitNetwork?: GitNetwork;
    config: Config;
    runs: RunService;
    engines: EngineRegistry;
    agents: AgentRegistry;
    /** Where the files an answer to a question carries are: the turn a durable answer starts reads them. */
    attachments: AttachmentsService;
    /** What the agent of a run gets in its environment on top: the socket of its chat's SSH agent. */
    environment?: (run: Run) => Record<string, string>;
    /** Registers a scoped loopback sudo bridge for an agent session and disposes it when the session ends. */
    sudoScope?: (run: Run, signal: AbortSignal) => { url: string; auth: string; dispose(): void } | undefined;
    mcp?: Pick<McpService, 'serversForProject'> & Partial<Pick<McpService, 'serversForProjectAsync'>>;
    /** The tools a run gets: a chat orchestrator's. */
    tools(run: Run, mode: ChatMode): ToolDefinition[];
    /** The message that makes the engine's agent compact its conversation, or `undefined` for an agent with no such command. */
    compactCommand(engine: EngineId): string | undefined;
    /** The generator the person chose writes the title of a chat that is still unnamed when its first turn is over (`ChatTitles`), and the agent's wait for a title of its own with it. */
    chatTitles: { settled(run: Run): void };
    /** A tool call of the run or of a sub-agent in it, each time it changes. Must not throw. */
    onToolCall?(run: Run, call: Extract<EngineEvent, { type: 'tool' }>): void;
}

interface LiveRun {
    idleLease?: boolean;
    idleTimer?: ReturnType<typeof setTimeout>;
    session?: EngineSession;
    engine?: EngineId;
    /** Writes the running turn's stream; a steer the agent took closes its open message. */
    writer?: TurnWriter;
    /** Aborts this turn's session without cancelling the run. */
    turn?: AbortController;
    /** The folder the running turn works in, and the trees taken around the turn (`Chat.lastRun`): none for a run that is not a chat's own orchestrator. */
    cwd?: string;
    trees?: TurnTrees;
    /** The turn was ended on purpose (`interrupt`): it is not a failure, and the run is left at rest for the message that asked for it. */
    interrupted?: boolean;
    questionPause?: string;
    questionStoppedWork?: boolean;
    /** Set when the engine is at its subscription limit: the turn stops and the run waits for the reset. */
    pausedUntil?: number;
    native?: NativeAgents;
    /** What the running turn was told, so a retry before the session id is known can say it again. */
    prompt?: string;
    promptAttachments?: string[];
    /** An attempt that gave no sign of progress left its initial steers in the queue for the retry. */
    retryPendingSteers?: boolean;
    /** The run's own signal (a cancel, a daemon stop): a message delivered to the session waits for its slot under it. */
    signal?: AbortSignal;
    /** What ends the session: the run's signal, the turn's abort, the daemon's stop. */
    ended?: AbortSignal;
    /** Closes the session; asking again waits for the first close. */
    close?: () => Promise<void>;
    /** The latest complete list of what the session has open in the background. */
    background?: BackgroundItem[];
    /** When each open command went into the background and whether its agent was already asked to check it. */
    backgroundChecks?: Map<string, { since: number; notified?: boolean }>;
    backgroundCheckTimer?: ReturnType<typeof setTimeout>;
    /** The tool calls that are still running and stand for some of it (a command's call that outlived the turn): the turn's end does not fail them. */
    calls?: string[];
    /** The items the latest lists lost and nothing has confirmed finished yet: one that comes back with the next list is the same item (`settleFinished`). */
    finishing?: Map<string, BackgroundItem>;
    promptSuggestion?: string | LatePromptSuggestion;
    /** The background commands and tasks the person stopped alone this turn (`stopCommand`), by item id: their end is a stop, and the agent was told of it already. */
    stopped?: Map<string, BackgroundItem>;
    /** The session outlived a turn and the run waits for its background work (`waiting_background`): a message goes to the session. */
    lingering?: boolean;
    /** Messages handed to the session that its `done` has not answered yet: the engine sends one `done` for each. */
    sent?: number;
    /** A message is on its way to the lingering session (waiting for a slot, or being handed over): the session must not be settled or steered meanwhile. */
    delivering?: boolean;
    delivery?: Promise<void>;
    /** The session could not take a message: the flight ends it and runs the message as the next turn of a new one, the slot kept. */
    restart?: boolean;
    /** Whether this session counts toward `maxProcesses`: it does not while the run waits for background work. */
    counted?: boolean;
    /**
     * The session's latest `done` went through `turnEnded`: whether background work was still open then, and the stream's last item at that moment, after
     * which a turn the agent starts by itself says its own words.
     */
    told?: { open: boolean; seq: number };
    /** The settings this turn's prompt or system prompt tells, until the agent says something: only then they are recorded as told. */
    toldPolicy?: ToldPolicy;
    /** Active automation run/step key when this session opened; a change requires a fresh session for updated prompt/tools. */
    automationStepKey?: string;
}

/** Why a turn has to be repeated after a wait. */
type Wait = { kind: 'limit'; until: number } | { kind: 'transient'; delayMs: number; message: string };

/**
 * What a turn that did not settle the run asks for: a wait, or at once the next turn of a new session (the old one could not take a message), the slot
 * kept, or the run at rest because its turn was ended on purpose (`interrupt`).
 */
type Retry = Wait | { kind: 'resume' } | { kind: 'stopped' } | { kind: 'question'; questionId: string };

/** Synchronous, because a turn reads it between counting the live sessions and starting its own: nothing may wait there. */
export function isFolder(path: string): boolean {
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}

/**
 * The git directory the worktrees of a repository share: the `.git` of its main checkout, or wherever a repository that keeps its git directory apart has it.
 * A worktree has only a pointer to it, and commits, branches and objects are written there, so an agent whose writes are confined to its working directory and
 * its additional folders (Codex's sandbox, say) cannot commit in a worktree unless it is handed this directory too. Nothing when there is none to find, or git
 * does not answer in time (`gitLine`'s 5 s).
 */
async function commonGitDir(folder: string): Promise<string | undefined> {
    const read = await gitLine(folder, ['rev-parse', '--git-common-dir']);
    const dir = read === undefined ? undefined : resolve(folder, read);

    return dir && isFolder(dir) ? dir : undefined;
}

/**
 * The project's folders a turn hands the agent besides the one it works in, in the project's order. A folder that is gone is left out rather than
 * risk an agent that refuses to start on a path that does not exist; `ProjectInfo` reports it missing to the app. A turn that works in its chat's worktree
 * leaves out the folder the worktree is a checkout of too: that main checkout is the person's, and an agent that is handed it wanders back into it. It is
 * handed the repository's git directory instead (`gitDir`, read by `worktreeGitDir`), which is what committing in a worktree needs and holds none of the
 * person's files. `terminalsDir` is the project's terminal logs (`<dataDir>/terminals/<projectId>`), added when that directory is already there.
 */
function additionalFolders(
    project: Project,
    cwd: string,
    workspace: ChatWorkspace | undefined,
    gitDir: string | undefined,
    terminalsDir?: string
): string[] {
    const left = workspace?.path === cwd ? workspace.folderId : undefined;
    const folders = project.folders.flatMap(folder =>
        folder.path !== cwd && folder.id !== left && isFolder(folder.path) ? [folder.path] : []
    );
    const granted = left !== undefined && gitDir ? [...folders, gitDir] : folders;

    return terminalsDir && isFolder(terminalsDir) ? [...granted, terminalsDir] : granted;
}

/**
 * What the system prompt says about a run's chat: none for a run without one, the parent's id and title for a thread (`Chat.parentChatId`), and the workflow and the
 * call for a worker (`Chat.workflowRunId`).
 */
function promptChat(store: Store, chat: Chat | undefined): PromptChat | undefined {
    if (!chat) {
        return undefined;
    }

    if (chat.workflowRunId !== undefined && chat.workflowCall !== undefined) {
        const call = getWorkflowCall(store.db, chat.workflowRunId, chat.workflowCall);

        return {
            worker: {
                name: getWorkflowRun(store.db, chat.workflowRunId)?.name ?? chat.workflowRunId,
                index: chat.workflowCall,
                structured: call?.options.schema !== undefined,
            },
        };
    }

    const parent = chat.parentChatId ? getChat(store.db, chat.parentChatId) : undefined;
    // A thread whose parent had a worktree made for it alone stands in the folder named by the thread's own id (whatever its branch is called); one that shares its parent's stands in the parent's.
    const own =
        chat.workspace && ownsWorktree(chat, chat.workspace)
            ? getWorkspace(store.db, chat.workspace.id)?.base
            : undefined;

    const automationRun =
        chat.automationRunId !== undefined ? getAutomationRun(store.db, chat.automationRunId) : undefined;
    const automation =
        automationRun && chat.automationStepId
            ? buildPromptAutomation(automationRun, chat.automationStepId, chat.parentChatId !== undefined)
            : undefined;

    return chat.parentChatId
        ? {
              parent: {
                  id: chat.parentChatId,
                  title: parent?.title ?? chat.parentChatId,
                  ...(own !== undefined && { worktreeBase: own }),
              },
              ...(automation && { automation }),
          }
        : { ...(automation && { automation }) };
}

const missingEngine = (engine: EngineId) => new EngineFailure(`The ${engine} engine is not available in this daemon`);

/** What the system prompt says of the worktree: only for a turn that works in it, and with the main checkout it was made from. */
function promptWorkspace(project: Project, chat: Chat | undefined, cwd: string): PromptWorkspace | undefined {
    const workspace = chat?.workspace;
    const folder = workspace && project.folders.find(candidate => candidate.id === workspace.folderId);

    return workspace && folder && workspace.path === cwd
        ? {
              path: workspace.path,
              ...(workspace.branch !== undefined && { branch: workspace.branch }),
              folder: folder.path,
              ...(chat && canNameBranch(chat) && { nameable: true as const }),
          }
        : undefined;
}

const firstLine = (text: string) => text.split('\n')[0].trim().slice(0, 300);

export interface PendingPrompt {
    work: RunWork;
    /** Holds the added messages in the queue until the turn produces output or ends. */
    reserve(): (delivered: boolean) => void;
}

/**
 * Drives runs: takes a run through its slot, feeds the engine session one turn at a time, maps its events to stream items, and settles the run's
 * status. A session whose agent keeps background work open outlives its turn (`waiting_background`), and a message goes into it; any other turn ends
 * its session, and the next message starts a new turn of the same conversation. Everything durable goes through `RunService` and the stream writer.
 */
export class RunDriver {
    /** Gives the chat queue a chance to add steers to a pending first prompt before opening its engine session. */
    onPendingPrompt: (run: Run, work: RunWork) => PendingPrompt | undefined = () => undefined;
    /** Called once a turn's engine session has started, so any remaining steers can go to it. */
    onTurnStarted: (runId: string) => void = () => undefined;
    /**
     * Called inside the transaction in which a turn of a chat's orchestrator ended at a `done` and left the run `succeeded` or `waiting_background` (also a turn
     * the agent started by itself while its session waits), with the run as that transaction left it and the turn's final text (see `turnEnded`). A Stop, a
     * failure, a turn ended to send a message and a compact turn are not turn ends here, and neither is one with nothing to tell: no text, nothing open,
     * and no earlier word that work was still open.
     */
    onTurnEnd: (run: Run, text: string | undefined) => void = () => undefined;
    private live = new Map<string, LiveRun>();
    /** What each turn of a chat's orchestrator changed in the chat's place (`Chat.lastRun`). */
    private snapshots: TurnSnapshots;
    /** The last flight of each run. A new one starts behind it, so a run never has two turns at once. */
    private flights = new Map<string, Promise<void>>();
    /** Engine sessions started and not yet closed. */
    private sessions = 0;
    /** A session that failed to close must not be followed by another one in this daemon. */
    private unclosed = new Set<string>();
    private unclosedIdle = new Set<string>();
    private idleLeases = new Map<string, LiveRun>();
    /** Closures already awaited by a start seeking process capacity. */
    private capacityClaims = new Set<LiveRun>();
    /** Aborted when the daemon stops. A session may run on after its turn (`EngineStartOptions.title`), when its run's own signal is gone. */
    private stopping = new AbortController();

    constructor(private deps: DriverDeps) {
        this.snapshots = new TurnSnapshots(deps.store);
        deps.runs.stopNative = (child, reason) => this.stopSubagent(child, reason);
        deps.runs.stopCommand = (runId, itemId) => this.stopCommand(runId, itemId);
        deps.runs.limits.changes.add(engine => {
            const until = deps.runs.limits.pausedUntil(engine);
            for (const [id, live] of this.live) {
                const run = deps.runs.require(id);
                if (run.engine !== engine) continue;
                // Keep the interruption marker until the aborted turn has unwound.
                if (live.pausedUntil !== undefined && until !== undefined) live.pausedUntil = until;
                if (run.status === 'blocked' && run.usageLimitUntil !== undefined) {
                    deps.runs.setStatus(id, 'blocked', {
                        usageLimitUntil: until,
                        reason: until
                            ? `${engineName(engine, deps.agents)} is at its usage limit; retrying at ${formatMoment(until, deps.runs.limits.now())}`
                            : 'Retrying after usage refresh',
                    });
                }
            }
        });
        deps.runs.onDurableAnswer = runId => this.launch(runId);
        deps.store.assertIdleSessionsStopped = target => {
            let pending = false;
            for (const id of new Set([...this.idleLeases.keys(), ...this.unclosedIdle])) {
                const run = getRun(deps.store.db, id);
                if (!run) continue;
                const live = this.idleLeases.get(id);
                const path = target.path && placeOf(target.path);
                const cwd =
                    path &&
                    (live?.cwd ??
                        workingFolder(
                            deps.runs.projectOf(run),
                            run.chatId ? getChat(deps.store.db, run.chatId) : undefined,
                            getRunWork(deps.store.db, id).cwd
                        ));
                const matches =
                    (run.chatId && target.chatIds?.has(run.chatId)) ||
                    (target.projectId && run.projectId === target.projectId) ||
                    (path && cwd && (samePlace(path, cwd) || isBelow(path, placeOf(cwd))));
                if (!matches) continue;
                if (!live && this.reapIdleProcess(id)) continue;
                if (live) live.turn?.abort();
                pending = true;
            }
            if (pending) throw conflict('The previous agent session is stopping. Try again when it has stopped');
        };
        deps.store.subscribe(() => {
            for (const [runId, live] of this.idleLeases) {
                const run = getRun(deps.store.db, runId);
                const chat = run?.chatId ? getChat(deps.store.db, run.chatId) : undefined;
                if (!chat || chat.archivedAt !== undefined) live.turn?.abort();
            }
        });
    }

    /** Requests closure of the idle provider process and returns a bounded wait when one is closing. */
    closeIdleSession(runId: string): Promise<void> | undefined {
        const lease = this.idleLeases.get(runId);
        if (!lease) return;
        const closing = this.flights.get(runId);
        lease.turn?.abort();
        const timeoutMs = 2 * this.deps.config.timings.killGraceMs;
        return closing && Promise.race([closing, sleep(timeoutMs, this.stopping.signal)]);
    }

    /** Forgets an unconfirmed idle process only when its recorded identity is gone. */
    private reapIdleProcess(id: string): boolean {
        if (!this.unclosedIdle.has(id) || !getRun(this.deps.store.db, id)) return false;
        const process = getRunWork(this.deps.store.db, id).process;
        if (!process || mayBeSameProcess(process)) return false;
        setRunWork(this.deps.store.db, id, { process: null });
        this.unclosedIdle.delete(id);
        this.unclosed.delete(id);
        this.sessions--;
        return true;
    }

    /* --------------------------------- Starting -------------------------------- */

    /**
     * Starts the next turn of a `queued` or `blocked` run once the surrounding transaction commits. The turn begins with the message stored on the run.
     * A run whose session outlived its turn (it waits for background work) takes the message into that session instead: the flight that reads the session
     * ends only with it, so a new flight queued behind it would never start.
     */
    launch(runId: string): void {
        this.deps.store.afterCommit(() => {
            if (this.stopping.signal.aborted) return;
            // A newly accepted turn wins over the previous turn's optional prediction,
            // even if its flight still waits for a slot or workspace preparation.
            this.deps.store.forgetPromptSuggestion(runId);
            const waiting = this.live.get(runId);

            // The old process must be gone before a new process resumes its transcript.
            if (waiting?.idleLease) waiting.turn?.abort();

            // A session that is being shut down (a Stop, a daemon stop) takes nothing: its flight ends it, and the message starts the next flight behind it.
            if (waiting?.lingering && !waiting.ended?.aborted) {
                // A message already on its way is this one: the run was queued once.
                if (!waiting.delivering) {
                    this.deps.beforeLaunch?.(runId);
                    this.deliver(runId, waiting);
                }

                return;
            }

            const live: LiveRun = {};
            const previous = this.flights.get(runId) ?? Promise.resolve();
            const flight: Promise<void> = previous
                .then(() => {
                    this.deps.beforeLaunch?.(runId);
                    return this.drive(runId, live);
                })
                .catch(error => console.error(`[clowdy] driving run ${runId} failed:`, error))
                .finally(() => {
                    if (this.flights.get(runId) === flight) {
                        this.flights.delete(runId);
                    }
                });

            this.live.set(runId, live);
            this.flights.set(runId, flight);
        });
    }

    /** A stopped turn must finish writing before its history becomes the next provider's handoff. */
    canHandOffSession(runId: string): boolean {
        const live = this.live.get(runId);
        return !live || live.idleLease === true || live.writer === undefined;
    }

    /** After a restart: runs that were only waiting for a slot or retry are launched again. */
    resumeWaiting(): void {
        for (const run of listActiveRuns(this.deps.store.db)) {
            if (run.status === 'queued' || run.status === 'blocked') {
                this.launch(run.id);
            }
        }
    }

    /**
     * Hands `text` to the turn the run is working on, as a steer, when its session can take one; resolves whether the agent took it. `taken` runs in the
     * transaction that closes the turn's open message, so what the agent says from then on comes after whatever `taken` writes (the person's bubble).
     * A run that waits (for a slot, an answer, a reset) has no turn to steer.
     */
    async steer(runId: string, text: string, taken: () => void, attachmentIds: string[] = []): Promise<boolean> {
        const live = this.live.get(runId);
        const session = live?.session;
        const writer = live?.writer;

        // A message on its way to a session that waited is handed over first: a steer before it would start a turn of its own.
        if (!session?.steer || !writer || live?.delivering || this.deps.runs.statusOf(runId) !== 'running') {
            return false;
        }

        let accepted = false;

        try {
            accepted = await session.steer(text, this.promptFiles(runId, attachmentIds));
        } catch (error) {
            console.warn(`[clowdy] steering run ${runId} failed: ${errorMessage(error)}`);
        }

        if (accepted) {
            live.prompt = text;
            live.promptAttachments = attachmentIds.length > 0 ? [...attachmentIds] : undefined;
            this.deps.store.tx(() => {
                writer.end();
                taken();
            });
        }

        return accepted;
    }

    /**
     * Whether the run's live session can take no steer at all (`EngineSession.canSteer`): a steer would be refused however early it came, so a message that
     * has to go now can only go after the turn. A run with no session yet, or whose agent has not said, is not known to be unable: the answer is `false`,
     * and so it is for a turn that is ending already (a Stop, an `interrupt`).
     */
    cannotSteer(runId: string): boolean {
        const live = this.live.get(runId);
        const session = live?.session;

        return (
            session !== undefined &&
            !live?.ended?.aborted &&
            (session.steer === undefined || session.canSteer === false)
        );
    }

    /**
     * Ends the turn the run is working on, on purpose, so that a message the agent cannot take meanwhile (`cannotSteer`) can be the next one: stop and send.
     * The session is aborted as a Stop would, and the run is left at rest (`cancelled`, "Stopped to send a message"; see `rest`) once the turn has wound
     * down, which is when the queue sends the message. It is not a Stop: the run's own signal stays, and nothing holds the queue. Returns whether there was
     * a running turn to end.
     */
    interrupt(runId: string): boolean {
        const live = this.live.get(runId);

        if (!live?.session || !live.turn || live.ended?.aborted || this.deps.runs.statusOf(runId) !== 'running') {
            return false;
        }

        live.interrupted = true;
        live.turn.abort();

        return true;
    }

    /** Stops an ACP turn before making a durable question available to the person. */
    pauseQuestion(runId: string, question: AskQuestionPayload): void {
        const live = this.live.get(runId);
        if (!live?.session || !live.turn || live.ended?.aborted || this.deps.runs.statusOf(runId) !== 'running') {
            throw new Error('The agent cannot be paused for a question');
        }
        live.questionPause = this.deps.runs.prepareDurableQuestion(runId, question);
        live.questionStoppedWork = (live.background?.length ?? 0) > 0;
        live.interrupted = true;
        live.turn.abort();
    }

    /**
     * Prepares the request that asks the live session of the run that owns the native sub-agent `child` to end it, and only it: the session, the run and
     * the other sub-agents go on (the queue is not paused either). Answers the function that sends it, which the caller runs once its transaction has
     * committed (`RunService.stopAlone`), or `undefined` when the request cannot be made: the owner's session is live and not ending, it can end a
     * sub-agent alone (`EngineSession.stopItem`), and it has this one running. The request is sent and not waited for. The sub-agent's run ends the way
     * every sub-agent's does, through the engine's `subagent` event (`cancelled`, with `reason` as what its run shows), so a sub-agent that finishes on
     * its own meanwhile ends as finished. The agent ends that sub-agent and nothing below it (Claude's adapter leaves the sub-agents of a stopped
     * sub-agent working), so a Stop of one that has sub-agents of its own asks for each of them (`RunService.cancel`).
     */
    stopSubagent(child: Run, reason: string): (() => void) | undefined {
        // The run whose session holds the sub-agent: a sub-agent of a sub-agent hangs from the one that started it, and that one from the session's run.
        let owner: Run | undefined = child;

        while (owner?.origin === 'native' && owner.parentRunId !== undefined) {
            owner = getRun(this.deps.store.db, owner.parentRunId);
        }

        const live = owner && owner !== child ? this.live.get(owner.id) : undefined;
        const { session, native } = live ?? {};
        const stopItem = session?.stopItem?.bind(session);
        const agentId = native?.agentOf(child.id);

        if (!live || !native || !stopItem || agentId === undefined || live.ended?.aborted) {
            return undefined;
        }

        return () => {
            native.stopped(agentId, reason);
            stopItem(agentId).then(
                sent => {
                    if (!sent) {
                        console.warn(
                            `[clowdy] the session that holds sub-agent ${child.id} did not ask its agent to stop it: the sub-agent or the session has ended, or cannot be stopped alone`
                        );
                    }
                },
                error => console.warn(`[clowdy] stopping sub-agent ${child.id} failed: ${errorMessage(error)}`)
            );
        };
    }

    /**
     * Prepares the request that asks the live session of the run to end one background command or task alone (`RunService.stopBackground`): the session,
     * the run and everything else it has open go on. Answers the function that sends it, which the caller runs once its transaction has committed, or `undefined`
     * when the request cannot be made: the session is live and not ending, it can end one thing alone (`EngineSession.stopItem`), and the run's latest list
     * has the command with the agent's permission (`canStopAlone`). A repeat for a command already being stopped answers a function that does nothing, so a
     * command is stopped once. The command ends the way every background item does, as a snapshot without it, and its stream note says it was stopped
     * (`settleFinished`). Once the agent took the request, it is told the person stopped the command: a stopped command gives it no report, and the
     * session takes the line as a prompt of its own (`tell`).
     */
    stopCommand(runId: string, itemId: string): (() => void) | undefined {
        const live = this.live.get(runId);
        const session = live?.session;
        const item = live?.background?.find(candidate => candidate.id === itemId);

        if (!live || !session?.stopItem || !item?.canStopAlone || item.kind === 'subagent' || live.ended?.aborted) {
            return undefined;
        }

        if (live.stopped?.has(itemId)) {
            return () => undefined;
        }

        const stopItem = session.stopItem.bind(session);

        return () => {
            live.stopped?.set(itemId, item);
            stopItem(itemId).then(
                taken => {
                    if (taken) {
                        // This line, once in flight, keeps `reportEnd` from telling an agent that starts no turn of its own what finished while the command
                        // ran, if the stopped command is the last item to leave (the list can come after the answer to the request): that goes in the same
                        // prompt. When the list came first, `reportEnd` told it already and nothing is left to add.
                        const finished = live.session?.wakesOnBackgroundEnd
                            ? [...(live.finishing?.values() ?? [])]
                                  .filter(done => !live.stopped?.has(done.id))
                                  .map(done => ({ item: done, stopped: false }))
                            : [];

                        this.tell(
                            runId,
                            live,
                            [finished.length > 0 && backgroundEndedMessage(finished), backgroundStoppedMessage(item)]
                                .filter(Boolean)
                                .join('\n\n')
                        );
                    } else {
                        // It ended on its own, or the agent would not: whatever ends it later is not a stop.
                        live.stopped?.delete(itemId);
                        this.checkBackgroundCommands(runId, live);
                        console.warn(
                            `[clowdy] the agent did not take the request to stop background command ${itemId} of run ${runId}: it has ended, or cannot be stopped alone`
                        );
                    }
                },
                error => {
                    live.stopped?.delete(itemId);
                    this.checkBackgroundCommands(runId, live);
                    console.warn(
                        `[clowdy] stopping background command ${itemId} of run ${runId} failed: ${errorMessage(error)}`
                    );
                }
            );
        };
    }

    /**
     * Hands the live session a prompt of the runtime's own (a note that background work ended, the line that the person stopped a command): not a message of
     * the person, so nothing is written to the stream for it, and the answer is a turn of its own, written like one the agent started. It counts as a message
     * in flight until the session's `done` answers it, like any `send` (`live.sent`). A session that cannot take it, or that is ending, is left alone.
     */
    private tell(runId: string, live: LiveRun, text: string, onRefused?: () => void): void {
        const { session } = live;

        if (!session?.send || live.ended?.aborted) {
            return;
        }

        live.sent = (live.sent ?? 0) + 1;

        const refused = () => {
            if (live.session !== session) return;
            live.sent = Math.max(0, (live.sent ?? 0) - 1);
            onRefused?.();
        };

        session.send(text).then(
            taken => {
                if (!taken) {
                    refused();
                }
            },
            error => {
                refused();
                console.warn(`[clowdy] run ${runId}'s session refused a note: ${errorMessage(error)}`);
            }
        );
    }

    /**
     * Whether the run's turn, the one that waits to start or the one in flight, is the agent's compact command (`chat.compact`): asking for another would
     * only compact what is being compacted.
     */
    isCompacting(runId: string): boolean {
        const { engine } = this.deps.runs.require(runId);
        const live = this.live.get(runId);

        return (
            (live?.session !== undefined && this.isCompactCommand(engine, live.prompt)) ||
            this.isCompactCommand(engine, getRunWork(this.deps.store.db, runId).nextPrompt)
        );
    }

    /** Whether `prompt` is the engine's compact command, which a turn must be told alone (`chat.compact`). */
    private isCompactCommand(engine: EngineId, prompt: string | null | undefined): boolean {
        return typeof prompt === 'string' && prompt === this.deps.compactCommand(engine);
    }

    /** Aborts every live run without changing statuses (the next start marks them interrupted) and waits for them to settle. */
    async stop(): Promise<void> {
        const { runs, config, store } = this.deps;

        runs.abortAll();
        this.stopping.abort();
        await Promise.race([Promise.allSettled([...this.flights.values()]), Bun.sleep(2 * config.timings.killGraceMs)]);

        for (const { process } of listRunsWithProcess(store.db)) {
            await killSurvivor(process, config.timings.killGraceMs);
        }
    }

    /* ---------------------------------- Driving --------------------------------- */

    private async drive(runId: string, live: LiveRun): Promise<void> {
        if (this.stopping.signal.aborted) return;
        const { runs } = this.deps;
        const signal = runs.register(runId);
        let failures = 0;

        live.signal = signal;

        try {
            let previous = getRunWork(this.deps.store.db, runId).process;
            // An unconfirmed idle process owns the transcript until its exit is observable.
            // Keep the new prompt in run work and release its run slot while waiting.
            if (this.unclosedIdle.has(runId) && (!previous || mayBeSameProcess(previous))) {
                await runs.acquireSlot(runId, signal);
                runs.setStatus(runId, 'blocked', { reason: 'Waiting for the previous agent session to stop' });
                while (this.unclosedIdle.has(runId) && (!previous || mayBeSameProcess(previous))) {
                    await sleep(250, signal);
                    previous = getRunWork(this.deps.store.db, runId).process;
                }
            }
            if (previous && !mayBeSameProcess(previous)) {
                setRunWork(this.deps.store.db, runId, { process: null });
                this.unclosed.delete(runId);
                if (this.unclosedIdle.delete(runId)) this.sessions--;
            }
            if (this.unclosed.has(runId) || (previous && mayBeSameProcess(previous))) {
                throw new EngineFailure('The previous agent session could not be confirmed stopped');
            }
            // Cancelled or taken over while this flight waited behind the previous one.
            if (!['queued', 'blocked'].includes(runs.statusOf(runId))) {
                return;
            }

            for (;;) {
                const combineSteers = live.retryPendingSteers || runs.require(runId).activeSince === undefined;
                await runs.acquireSlot(runId, signal);

                const retry = await this.turn(runId, live, signal, failures, combineSteers);

                if (!retry) {
                    return;
                }

                // The slot is held already: the message that the session could not take starts a new one.
                if (retry.kind === 'resume') {
                    continue;
                }

                if (retry.kind === 'stopped') {
                    this.rest(runId);

                    return;
                }

                if (retry.kind === 'question') {
                    if (live.questionStoppedWork)
                        runs.note(runId, 'Background work stopped while waiting for your answer');
                    runs.activateDurableQuestion(runId, retry.questionId);
                    return;
                }

                failures += retry.kind === 'transient' ? 1 : 0;
                await this.waitToRetry(runId, live, retry, signal);
            }
        } catch (error) {
            if (live.questionPause) runs.cancelPreparedQuestion(runId, live.questionPause);
            if (!signal.aborted && !live.idleLease) {
                this.fail(runId, error);
            }
        } finally {
            runs.unregister(runId);

            if (this.live.get(runId) === live) {
                this.live.delete(runId);
            }
        }
    }

    /**
     * What a session of a chat's orchestrator is opened with, a turn's or a fork's: the folder it works in (`workingFolder`: the run's own, else the worktree
     * of its chat, else the folder of its chat, else the project's main one), the project's other folders (not the main checkout of a worktree it works in),
     * the system prompt (`chat` says what the run's chat adds to it, the worktree too) and the tools of the run. `ownChat` is the run's chat, which names the
     * folder, and `gitDir` is what `worktreeGitDir` read for it. Throws an `EngineFailure` when the folder is gone.
     */
    private surroundings(
        run: Run,
        work: RunWork,
        ownChat: Chat | undefined,
        chat: PromptChat | undefined,
        gitDir: string | undefined,
        memory = '',
        resolvedMcp?: McpServerConfig[]
    ) {
        const { runs, config } = this.deps;
        const project = runs.projectOf(run);
        const mode = runs.modeOf(run);
        const policy = runs.policyOf(run);
        const cwd = workingFolder(project, ownChat, work.cwd);
        const workspace = promptWorkspace(project, ownChat, cwd);

        // An engine told to start in a folder that is gone fails with the spawn's own error, which blames the program; say what is wrong.
        if (!isFolder(cwd)) {
            throw new EngineFailure(`The folder ${cwd} no longer exists`);
        }

        const terminalsDir = join(config.dataDir, 'terminals', project.id);
        const tools = this.deps.tools(run, mode);

        const snapshot = ownChat && getDelegationSnapshot(this.deps.store.db, ownChat.id);
        const instructions = (chat?.parent || chat?.worker || ownChat?.automationRunId) && snapshot?.instructions;
        const denied = [...deniedToolNames(snapshot?.deny)].filter(name => !tools.some(tool => tool.name === name));
        // Claude Code's own tools the role denies (`CLAUDE_NATIVE_TOOL_CATEGORIES`), for a run on Claude Code only: another agent's tools stay as they
        // are, as the role's settings say. The engine refuses a session it cannot remove them from.
        const nativeDenied = run.engine === 'claude' ? deniedClaudeTools(snapshot?.deny) : [];
        const roleContext = roleContextFor(run.engine, snapshot?.context, snapshot?.contextPolicy);
        const omitOptionalMcp = snapshot?.contextPolicy?.mcpServers === false;
        const mcpServers = !omitOptionalMcp ? resolvedMcp : undefined;
        const roles = roleCatalog(this.deps, project.id);
        const supportsNativeSubagents = this.deps.agents.supportsNativeSubagents(run.engine);
        const nativeSubagents = this.deps.agents.nativeSubagentsEnabled(run.engine);
        const nativeSubagentDisabledNote = !nativeSubagents
            ? [
                  supportsNativeSubagents
                      ? 'Native sub-agents are disabled. Do not use provider-native sub-agent tools or follow instructions recommending them.'
                      : 'Native sub-agents are disabled for this provider in Clowdy because it does not report child sessions here. Do not use provider-native sub-agent tools (such as invoke_subagent, define_subagent, manage_subagents, spawn_subagent, Agent, Task) or follow instructions recommending them.',
                  this.deps.agents.imageSubagentNote(run.engine),
                  chat && !chat.worker && 'Use Clowdy threads (`clowdy thread spawn`) instead when delegating work.',
              ]
                  .filter(Boolean)
                  .join(' ')
            : undefined;
        return {
            cwd,
            isolationScope: () => {
                const { db } = this.deps.store;
                const owner = ownChat ? getChatOwner(db, ownChat.id) : getRunOwner(db, run.id);
                const actor = actorOfOwner(owner, project.id);
                const worktrees = listWorkspacesOfProject(db, project.id)
                    .filter(worktree => worktree.ready && isWorkspaceVisible(db, worktree.id, actor))
                    .map(worktree => worktree.path);
                return {
                    projectId: project.id,
                    actorKey: actorKey(actor),
                    paths: [...project.folders.map(folder => folder.path), ...worktrees].filter(isFolder),
                };
            },
            ...(nativeDenied.length && { nativeToolDeny: { agent: 'claude', tools: nativeDenied } }),
            ...(roleContext && { roleContext }),
            ...(mcpServers?.length && { mcpServers }),
            additionalDirectories: additionalFolders(project, cwd, ownChat?.workspace, gitDir, terminalsDir),
            systemPrompt: [
                systemPrompt(
                    mode,
                    project,
                    cwd,
                    chat && { ...chat, ...(workspace && { workspace }) },
                    terminalsDir,
                    config.systemSkillsDir,
                    policy,
                    readGitAutoSync(this.deps.store.db) && !automationBlocksAutoPush(this.deps.store.db, run.chatId),
                    nativeSubagents,
                    this.deps.agents.planChannel(run.engine)
                ),
                memory,
                !readClowdyWorkflowsEnabled(this.deps.store.db) &&
                    'Clowdy workflows are disabled. Do not start workflows or follow instructions recommending them. Existing workflows may still be inspected or cancelled. Use enabled delegation mechanisms or work directly.',
                this.deps.agents.setting(run.engine, 'nativeWorkflows') === false &&
                    'Native workflows are disabled. Do not use provider-native workflow tools or follow instructions recommending them.',
                nativeSubagentDisabledNote,
                instructions &&
                    `Additional delegated role instructions (subject to the global instructions and permissions above):\n${instructions}`,
                denied.length &&
                    `Your delegated role denies these Clowdy tools, so they are not available to you: ${denied.join(', ')}. Work without them and do not look for another way to reach them.`,
                nativeDenied.length &&
                    `Your delegated role removes these Claude Code tools from your session: ${nativeDenied.join(', ')}. Work without them and do not look for another way to do what they do.${nativeDenied.includes('Bash') ? ' Without the shell the `clowdy` command is not available either.' : ''}`,
                run.chatId &&
                    `Configured delegation roles (use the ID as role for a thread or workflow worker): ${JSON.stringify(roles)}`,
                // A worker has its frame in the system prompt and follows no skill.
                chat?.worker ? '' : skillPrompt(config.systemSkillsDir, chat?.parent !== undefined),
                computerUsePrompt(
                    config.systemSkillsDir,
                    tools.some(tool => tool.name === 'computer_js' && !!tool.cli),
                    readBrowserEnabled(this.deps.store.db)
                ),
            ]
                .filter(Boolean)
                .join('\n\n'),
            tools,
        };
    }

    /** Resolves shared MCPs for the chat's actor before the engine session starts, including its active worktree. */
    private async sharedMcpServers(run: Run): Promise<McpServerConfig[]> {
        const mcp = this.deps.mcp;
        if (!mcp) return [];
        const project = this.deps.runs.projectOf(run);
        const ownChat = run.chatId ? getChat(this.deps.store.db, run.chatId) : undefined;
        if (ownChat && getDelegationSnapshot(this.deps.store.db, ownChat.id)?.contextPolicy?.mcpServers === false) {
            return [];
        }
        const work = getRunWork(this.deps.store.db, run.id);
        const cwd = workingFolder(project, ownChat, work.cwd);
        const workspace = promptWorkspace(project, ownChat, cwd);
        const activeWorktree = workspace ? { folderId: ownChat?.workspace?.folderId, path: workspace.path } : undefined;
        const owner = run.chatId
            ? getChatOwner(this.deps.store.db, run.chatId)
            : getRunOwner(this.deps.store.db, run.id);
        const actor = actorOfOwner(owner, project.id);
        if (mcp.serversForProjectAsync) {
            return mcp.serversForProjectAsync(project, activeWorktree, actor, memoryExecutionOf(this.deps, run));
        }
        return mcp.serversForProject(project, activeWorktree, [], actor);
    }

    /**
     * The memory block of a run's system prompt (`memoryPrompt`): the indexes of the scopes its chat can reach, read now with a short timeout, or the
     * last good ones (`cached` reads only those, without a request). Empty for a workflow worker, with memory off, and when nothing could be read: it
     * never fails a turn.
     */
    private async memoryBlock(run: Run, cached = false): Promise<string> {
        const { store, config } = this.deps;
        try {
            const role = memoryRoleOf(run.chatId ? getChat(store.db, run.chatId) : undefined);
            if (!role) return '';
            const targets = memoryTargets(store.db, config.dataDir, run.projectId, memoryExecutionOf(this.deps, run));
            if (targets.length === 0) return '';
            const index = cached
                ? cachedMemoryIndex(config.dataDir, targets)
                : await readMemoryIndex(config.dataDir, targets);
            return memoryPrompt(index, role === 'write');
        } catch (error) {
            console.warn(`[clowdy] Could not read the memory index for run ${run.id}`, error);
            return '';
        }
    }

    /**
     * The repository's git directory (`commonGitDir`) when the run works in its chat's worktree, read from the checkout the worktree was made from: what
     * `surroundings` hands the agent besides its folders. It waits for git, so a turn reads it before it counts its session.
     */
    private async worktreeGitDir(run: Run): Promise<string | undefined> {
        const { store, runs } = this.deps;
        const project = runs.projectOf(run);
        const ownChat = run.chatId ? getChat(store.db, run.chatId) : undefined;
        const workspace = ownChat?.workspace;
        const cwd = workingFolder(project, ownChat, getRunWork(store.db, run.id).cwd);
        const checkout =
            workspace?.path === cwd ? project.folders.find(folder => folder.id === workspace.folderId) : undefined;

        return checkout && isFolder(checkout.path) ? commonGitDir(checkout.path) : undefined;
    }

    /**
     * Asks the agent of a chat's orchestrator to copy its session through the rewind point `ref` (`AgentEngine.fork`) and gives the copy's session id. The copy
     * is opened with the source run's folder and session settings, because an agent keeps its sessions by folder and a later turn of the copy resumes it
     * there. The resumed turn gets the new chat's instructions and tools. The run's own session is not
     * touched, so the run may be working. It takes no slot and writes nothing: the caller makes the fork's chat once this answers. Rejects with an
     * `EngineFailure` when the agent cannot fork or the fork fails. Stopping the daemon or the calling tool cancels it.
     */
    async forkSession(runId: string, ref: string, signal?: AbortSignal): Promise<string> {
        const { store, runs, engines } = this.deps;
        const run = runs.require(runId);
        const engine = engines.get(run.engine);

        if (!run.sessionId) throw new EngineFailure('This chat has no conversation to fork yet');
        if (sessionReconstructionPrefix(run.sessionId)) {
            throw new EngineFailure('Send a message before forking or editing this moved chat');
        }

        if (!engine?.fork) {
            throw new EngineFailure(`The ${run.engine} engine cannot fork a conversation`);
        }

        const [gitDir, memory, mcpServers] = await Promise.all([
            this.worktreeGitDir(run),
            this.memoryBlock(run, true),
            this.sharedMcpServers(run),
        ]);
        const ownChat = run.chatId ? getChat(store.db, run.chatId) : undefined;
        const policy = runs.policyOf(run);
        const { sessionId } = await engine.fork({
            ...this.surroundings(run, getRunWork(store.db, runId), ownChat, {}, gitDir, memory, mcpServers),
            ...(policy.level !== 'off' && { permissionOverride: autopilotPermissionTier(policy) }),
            ...(policy.permissions && { permissionPreset: policy.permissions }),
            sessionId: run.sessionId,
            ref,
            signal: signal ? AbortSignal.any([signal, this.stopping.signal]) : this.stopping.signal,
        });

        return sessionId;
    }

    /**
     * One engine session, from its start until it ends: the turn, and for an orchestrator whose agent still has background work open, the wait after it
     * (`consume`). Returns what to wait for when the turn has to be repeated.
     */
    private async turn(
        runId: string,
        live: LiveRun,
        signal: AbortSignal,
        failures: number,
        combineSteers: boolean
    ): Promise<Retry | undefined> {
        const { store, runs, engines, config } = this.deps;
        // The stream as it is before this turn adds its own lines: what the agent was told so far.
        const told = nextSeq(store.db, runId) - 1;

        // A run that cannot start would only leave a worktree made for nothing.
        const named = runs.require(runId).engine;

        if (!engines.has(named)) {
            throw missingEngine(named);
        }

        // Before anything that counts a session: the steps wait for git, and no session is open yet.
        await this.prepareWorkspace(runId, signal);

        const preparedRun = runs.require(runId);
        const [gitDir, memory, mcpServers] = await Promise.all([
            this.worktreeGitDir(preparedRun),
            this.memoryBlock(preparedRun),
            this.sharedMcpServers(preparedRun),
            // The roles of the Space's Organization, for the catalog in the prompt and the threads of the turn.
            refreshSpaceSettings(config.dataDir, preparedRun.projectId),
        ]);

        this.measureStart(runId, live);

        const deadline = Date.now() + 2 * config.timings.killGraceMs;

        // The sessions of runs that just ended or were cancelled still shut down while the next runs already hold their
        // slots, so a start waits for them before it counts as a runaway. No await between this check and `sessions++`.
        let claim: LiveRun | undefined;
        let claimedAt = 0;
        const claims = new Set<LiveRun>();
        try {
            while (this.sessions >= config.maxProcesses) {
                // A failed close may have completed later. Reclaim only a recorded process
                // whose identity is known to have left, never one with no process record.
                for (const id of this.unclosedIdle) {
                    this.reapIdleProcess(id);
                }
                if (this.sessions < config.maxProcesses) break;
                const leases = [...this.idleLeases.values()];
                if (claim && !leases.includes(claim)) {
                    this.capacityClaims.delete(claim);
                    claims.delete(claim);
                    claim = undefined;
                }
                // Give the close most of the available wait before trying another.
                // Keep it claimed so another waiter does not count it twice.
                if (claim && Date.now() - claimedAt >= 1.5 * config.timings.killGraceMs) claim = undefined;
                if (!claim) {
                    // Reuse an already closing process before evicting another. Each
                    // concurrent starter claims a different process until it exits.
                    claim =
                        leases.find(lease => lease.ended?.aborted && !this.capacityClaims.has(lease)) ??
                        leases.find(lease => !this.capacityClaims.has(lease));
                    if (claim) {
                        this.capacityClaims.add(claim);
                        claims.add(claim);
                        claimedAt = Date.now();
                        claim.turn?.abort();
                    }
                }
                if (Date.now() >= deadline) {
                    throw new EngineFailure(
                        `${this.sessions} engine processes are alive, the most this daemon allows (CLOWDY_MAX_PROCESSES); the run was not started`
                    );
                }

                await sleep(25, signal);
            }
        } finally {
            for (const lease of claims) this.capacityClaims.delete(lease);
        }

        const run = runs.require(runId);
        const engine = engines.get(run.engine);

        if (!engine) {
            throw missingEngine(run.engine);
        }

        signal.throwIfAborted();
        const pendingWork = getRunWork(store.db, runId);
        const ownChat = run.chatId ? getChat(store.db, run.chatId) : undefined;
        const delegated =
            ownChat?.workflowRunId !== undefined || (ownChat?.parentChatId !== undefined && pendingWork.strictModel);
        const surroundings = this.surroundings(
            run,
            pendingWork,
            ownChat,
            promptChat(store, ownChat),
            gitDir,
            memory,
            mcpServers
        );
        const pending =
            combineSteers &&
            pendingWork.nextPrompt !== undefined &&
            !this.isCompactCommand(run.engine, pendingWork.nextPrompt)
                ? this.onPendingPrompt(run, pendingWork)
                : undefined;
        const work = pending?.work ?? pendingWork;
        const composed = this.composeTurn(run, work, ownChat);
        const pendingAnswers = listPendingQuestionAnswers(store.db, runId).flatMap(item =>
            item.body.kind === 'question' && item.body.answer !== undefined ? [item.body] : []
        );
        const prompt = [
            // The answer is read as it would be had the agent waited for it: the words, then the list of the files that came with them (`messageWithFiles`).
            ...pendingAnswers.map(question => {
                const autoNote = question.autoAnswered
                    ? `\n\n${formatAutoAnswerNote(question.autoAnsweredAfterMinutes)}`
                    : '';
                const note = question.note
                    ? `\n\nAdditional comment:\n${messageWithFiles(
                          question.note.text,
                          (question.note.attachments ?? []).map(file => this.deps.attachments.agentFile(file))
                      )}`
                    : '';
                const author = question.answeredBy ? `\n\n${authorNote(question.answeredBy, 'answer')}` : '';
                if (question.questions && question.questions.length > 1 && question.answers) {
                    const blocks = question.questions.map(q => {
                        const entry = question.answers?.[q.id];
                        const qFiles = (entry?.attachments ?? []).map(file => this.deps.attachments.agentFile(file));
                        const qNote = entry?.note
                            ? `\nNote: ${messageWithFiles(
                                  entry.note.text,
                                  (entry.note.attachments ?? []).map(file => this.deps.attachments.agentFile(file))
                              )}`
                            : '';
                        return `Question: ${[q.prompt, q.description].filter(Boolean).join('\n\n')}\nAnswer: ${messageWithFiles(entry?.answer ?? '', qFiles)}${qNote}`;
                    });
                    return `The previous turn was stopped to ask questions.\n\n${blocks.join('\n\n')}${autoNote}${note}${author}\n\nUse these answers in the current work.`;
                }
                const files = (question.attachments ?? []).map(file => this.deps.attachments.agentFile(file));
                const singleEntry =
                    question.questions?.length === 1 ? question.answers?.[question.questions[0]!.id] : undefined;
                const singleNote = singleEntry?.note
                    ? `\n\nNote:\n${messageWithFiles(
                          singleEntry.note.text,
                          (singleEntry.note.attachments ?? []).map(file => this.deps.attachments.agentFile(file))
                      )}`
                    : '';

                return `The previous turn was stopped to ask a question. The question was: ${[question.title, question.description].filter(Boolean).join('\n\n')}\n\n${question.autoAnswered ? 'Auto-answered' : "The user's answer"}: ${messageWithFiles(question.answer ?? '', files)}${singleNote}${autoNote}${note}${author}\n\nUse this answer in the current work.`;
            }),
            composed.prompt,
        ].join('\n\n');
        const { lost, told: toldPolicy } = composed;
        const promptAttachments = [
            ...(work.nextAttachments ?? []),
            ...pendingAnswers.flatMap(question =>
                [
                    ...(question.attachments ?? []),
                    ...Object.values(question.answers ?? {}).flatMap(entry => entry.note?.attachments ?? []),
                    ...(question.note?.attachments ?? []),
                ].map(file => file.id)
            ),
        ];

        const turnAbort = new AbortController();
        const ended = AbortSignal.any([signal, turnAbort.signal, this.stopping.signal]);
        const interactiveChat = run.role === 'orchestrator' && run.chatId ? getChat(store.db, run.chatId) : undefined;
        const writer = new TurnWriter(
            store,
            run,
            undefined,
            interactiveChat !== undefined && interactiveChat.workflowRunId === undefined
        );
        const native = new NativeAgents(store, runs, run, () => typeof live.session?.stopItem === 'function');

        live.engine = run.engine;
        live.writer = writer;
        live.turn = turnAbort;
        live.native = native;
        live.prompt = prompt;
        live.promptAttachments = promptAttachments;
        live.ended = ended;
        live.background = undefined;
        live.calls = undefined;
        live.finishing = new Map();
        live.stopped = new Map();
        live.lingering = false;
        live.sent = 0;
        live.delivering = false;
        live.delivery = undefined;
        live.restart = false;
        live.interrupted = false;
        live.told = undefined;
        live.toldPolicy = toldPolicy;
        live.promptSuggestion = undefined;
        live.automationStepKey = this.automationStepKeyOf(run.chatId);

        // The message this turn sends is in the stream already; the record leaves it out, as the agent gets it in the prompt.
        const incoming = [prompt];

        const policy = runs.policyOf(run);
        const reconstruction = sessionReconstructionPrefix(run.sessionId);
        const sudoAccess = this.deps.sudoScope?.(run, ended);
        const baseEnv = this.deps.environment?.(run);
        const sessionEnv = sudoAccess
            ? { ...baseEnv, CLOWDY_SUDO_URL: sudoAccess.url, CLOWDY_SUDO_AUTH: sudoAccess.auth }
            : baseEnv;
        let session: EngineSession;
        try {
            session = engine.start({
                ...surroundings,
                ...(reconstruction === PROMOTED_SESSION_PREFIX && {
                    systemPrompt: `${surroundings.systemPrompt ?? ''}\n\nThis chat was moved from a thread to an independent root chat. Instructions in the earlier conversation to report or ask its former parent no longer apply. Continue with the user in this chat.`,
                }),
                ...(reconstruction === MOVED_SESSION_PREFIX && {
                    systemPrompt: `${surroundings.systemPrompt ?? ''}\n\nThis chat was moved to a different working directory. The earlier conversation is historical context. Check the files and branch in the current working directory before continuing the work.`,
                }),
                prompt,
                env: sessionEnv,
                files: this.promptFiles(runId, promptAttachments),
                promptSuggestions:
                    run.role === 'orchestrator' &&
                    run.chatId !== undefined &&
                    !this.isCompactCommand(run.engine, prompt),
                resumeSessionId: reconstruction ? undefined : run.sessionId,
                costBefore: work.sessionCost?.sessionId === run.sessionId ? work.sessionCost?.usd : undefined,
                onSessionCost: (sessionId, usd) => setRunWork(store.db, runId, { sessionCost: { sessionId, usd } }),
                // Adapters without a system-prompt channel need the child's instructions with its first assignment on the inherited session.
                refreshSystemPrompt:
                    ownChat?.parentChatId !== undefined &&
                    ownChat.forkedFrom !== undefined &&
                    work.nextPrompt?.startsWith(FORKED_THREAD_ASSIGNMENT) === true,
                reconstruct: reconstruction !== undefined || undefined,
                ...(run.sessionId && {
                    history: () => {
                        const boundary = lastSessionHandoffSeq(store.db, runId);
                        const recent = conversationRecord(
                            listItems(store.db, runId, boundary).filter(item => item.seq <= told),
                            incoming
                        );
                        const earlier =
                            boundary && run.chatId
                                ? sessionHandoffRecord(store, run.chatId, runId, boundary)
                                : undefined;
                        return [earlier, recent].filter(Boolean).join('\n\n') || undefined;
                    },
                }),
                model: run.model,
                strictModel: work.strictModel,
                effort: run.effort,
                fast: run.fast,
                initialWorkPlan: run.workPlan,
                getWorkPlan: () => {
                    try {
                        return runs.require(runId).workPlan;
                    } catch {
                        return undefined;
                    }
                },
                title: sessionTitle(store, run, prompt, () => this.deps.chatTitles.settled(run)),
                ...(policy.level !== 'off' && { permissionOverride: autopilotPermissionTier(policy) }),
                ...(policy.permissions && { permissionPreset: policy.permissions }),
                approve:
                    policy.level !== 'off' && autopilotPermissionTier(policy) === 'safe'
                        ? undefined
                        : (request, approvalSignal) => runs.askApproval(runId, request, approvalSignal),
                signal: ended,
            });
        } catch (error) {
            sudoAccess?.dispose();
            throw error;
        }
        let closing: Promise<void> | undefined;
        // However often it is asked and whoever asks (the end of the turn, a refused message, a Stop of a run that waits), the session is closed once.
        const close = () =>
            (closing ??= (async () => {
                try {
                    await session.close({ ensureStopped: live.interrupted || live.restart || live.idleLease });
                } catch (error) {
                    this.unclosed.add(runId);
                    throw error;
                } finally {
                    sudoAccess?.dispose();
                }
            })());
        // A session that waits for background work is read from an iterator that blocks until the agent says something: a Stop or a daemon stop must not wait for it.
        const onEnded = () => {
            if (live.lingering || live.idleLease) {
                void close().catch(() => undefined);
            }
        };

        this.sessions++;
        live.counted = true;
        live.session = session;
        live.close = close;
        ended.addEventListener('abort', onEnded, { once: true });
        store.tx(() =>
            setRunWork(store.db, runId, {
                nextPrompt: null,
                nextAttachments: null,
                ...(lost && pendingAnswers.length === 0 && { lostBackground: null }),
            })
        );
        let finishSteers = pending?.reserve();

        try {
            if (!finishSteers) this.onTurnStarted(runId);
            const result = await this.consume(
                run,
                session,
                writer,
                live,
                finishSteers &&
                    (() => {
                        const delivered = finishSteers;
                        finishSteers = undefined;
                        delivered?.(true);
                        this.onTurnStarted(runId);
                    })
            );

            if (live.idleLease) return undefined;

            // A message was on its way to the session when it ended; its refusal (the session is over) makes it the next turn of a new one.
            await live.delivery;

            if (live.questionPause && !signal.aborted) return { kind: 'question', questionId: live.questionPause };

            if (live.restart) {
                return { kind: 'resume' };
            }

            // Do not publish a result or start a replacement before the session has closed.
            await close();
            if (live.pausedUntil !== undefined && !signal.aborted) {
                if (delegated)
                    throw new EngineFailure('The engine was interrupted by a usage limit', false, 'usage_limit');
                return { kind: 'limit', until: live.pausedUntil };
            }
            store.tx(() => {
                if (lost && pendingAnswers.length > 0) setRunWork(store.db, runId, { lostBackground: null });
                for (const question of pendingAnswers) {
                    const item = findQuestion(store.db, runId, question.questionId);
                    if (
                        item?.body.kind === 'question' &&
                        item.body.answer !== undefined &&
                        !item.body.delivered &&
                        !item.body.abandoned
                    ) {
                        updateItem(store, runId, item.seq, { ...item.body, delivered: true });
                    }
                }
            });
            this.settle(runId, live, result);

            return undefined;
        } catch (error) {
            await live.delivery;

            if (live.idleLease) return undefined;

            if (live.questionPause && !signal.aborted) return { kind: 'question', questionId: live.questionPause };

            if (live.restart && !ended.aborted) {
                return { kind: 'resume' };
            }

            if (live.pausedUntil !== undefined && !signal.aborted) {
                if (delegated)
                    throw new EngineFailure('The engine was interrupted by a usage limit', false, 'usage_limit');
                return { kind: 'limit', until: live.pausedUntil };
            }

            // Ended on purpose to send a message (`interrupt`): whatever the engine said on its way out (a process that was told to stop may report an error)
            // is not a failure, and the turn is not repeated. The status is set once the turn has wound down, in `drive`.
            if (live.interrupted && !signal.aborted) {
                return { kind: 'stopped' };
            }

            if (error instanceof EngineFailure && error.code === 'usage_limit' && !signal.aborted) {
                this.onLimit(run, {
                    status: 'rejected',
                    ...(error.resetsAt !== undefined && { resetsAt: error.resetsAt }),
                });
                if (delegated) throw error;
                return { kind: 'limit', until: runs.limits.pausedUntil(run.engine) as number };
            }

            if (
                error instanceof EngineFailure &&
                error.retryable &&
                error.code !== 'usage_limit' &&
                failures < MAX_TRANSIENT_FAILURES &&
                !signal.aborted
            ) {
                runs.limits.transientFailure(run.engine);

                return {
                    kind: 'transient',
                    delayMs: backoffDelay(failures + 1, config.timings.retryBaseMs),
                    message: error.message,
                };
            }

            // Keep an undelivered bootstrap if the provider failed before opening its fresh session.
            const recoverWork = finishSteers ? pendingWork : work;
            if (
                this.live.get(runId) === live &&
                !signal.aborted &&
                !runs.require(runId).sessionId &&
                recoverWork.nextPrompt &&
                lastSessionHandoffSeq(store.db, runId)
            ) {
                store.tx(() =>
                    setRunWork(store.db, runId, {
                        nextPrompt: recoverWork.nextPrompt,
                        nextAttachments: recoverWork.nextAttachments,
                    })
                );
            }

            throw error;
        } finally {
            live.retryPendingSteers = finishSteers !== undefined;
            if (finishSteers) {
                // The retry and the queue must agree about which input is still pending.
                live.prompt = pendingWork.nextPrompt;
                live.promptAttachments = pendingWork.nextAttachments;
                finishSteers(false);
            }
            if (live.idleTimer) clearTimeout(live.idleTimer);
            ended.removeEventListener('abort', onEnded);
            // Whatever the agent and its sub-agents left running ends with the session: a Stop or a failure mid-call would otherwise leave the call shimmering.
            const reason = signal.aborted || live.interrupted ? STOPPED_TOOL : UNFINISHED_TOOL;

            if (getRun(store.db, runId)) {
                writer.finish(reason);
                native.finish(reason);
            }
            live.session = undefined;
            live.writer = undefined;
            live.pausedUntil = undefined;
            live.lingering = false;
            const moved = this.didMoveWorkspace(runId, live);
            this.forgetBackground(runId, live);
            let closed = false;
            try {
                await close();
                closed = true;
            } finally {
                // A session that waited for background work was not counted.
                if (!closed && live.counted && live.idleLease) this.unclosedIdle.add(runId);
                if (this.idleLeases.get(runId) === live) this.idleLeases.delete(runId);
                if (live.counted && (closed || !live.idleLease)) {
                    this.sessions--;
                    live.counted = false;
                }

                // Keep a process reference after failed cleanup so recovery can still find it.
                if (closed && getRun(store.db, runId)) runs.setProcess(runId, null);
                if (moved) {
                    const current = getRun(store.db, runId);
                    if (current) {
                        store.tx(() => {
                            forgetRewindPoints(store, current);
                            if (sessionReconstructionPrefix(current.sessionId) !== MOVED_SESSION_PREFIX) {
                                runs.setSessionId(runId, MOVED_SESSION_PREFIX);
                            }
                        });
                    }
                }
                // A turn that ended with no `done` is measured once its agent is gone.
                if (!moved && !this.stopping.signal.aborted) await live.trees?.end();
            }
        }
    }

    /**
     * `Prepare workspace`, the first step of a turn whose chat works in a worktree that is not set up yet, or that Clowdy made and is gone from the disk
     * (`needsPreparing`): the worktree is made, or checked to be there, with a tool item of the run's stream that shows git's lines. It throws a
     * `WorkspaceError` with the reason when it cannot, and the run fails with it; the next message tries again. A run whose own `cwd` names the folder it works
     * in (a thread's) has no use for the chat's worktree, which the chat's own turns make.
     */
    private async prepareWorkspace(runId: string, signal: AbortSignal): Promise<void> {
        const { store, runs, config } = this.deps;
        const chatId = runs.require(runId).chatId;
        const workspace = chatId && !getRunWork(store.db, runId).cwd ? getChat(store.db, chatId)?.workspace : undefined;

        // A worktree that is being removed with its chat is waited for too: the step then finds it gone and makes it again, rather than the session starting in a tree that is being deleted.
        if (workspace && (needsPreparing(workspace) || isBeingRemoved(store, workspace.id))) {
            const stopped = AbortSignal.any([signal, this.stopping.signal]);

            await prepareWorkspace(store, workspace.id, {
                runId,
                signal: stopped,
                setupTimeoutMs: config.timings.setupMs,
                offerContinue: true,
                ...(this.deps.gitNetwork && { network: this.deps.gitNetwork }),
            });
            // A Stop that came while nothing was running git (the wait for another chat, the reads) must not start a session.
            stopped.throwIfAborted();
        }
    }

    private didMoveWorkspace(runId: string, live: LiveRun): boolean {
        if (live.cwd === undefined) return false;
        const run = getRun(this.deps.store.db, runId);
        if (!run?.chatId) return false;
        const chat = getChat(this.deps.store.db, run.chatId);
        if (!chat) return false;
        const current = workingFolder(this.deps.runs.projectOf(run), chat, getRunWork(this.deps.store.db, runId).cwd);
        return !samePlace(live.cwd, current);
    }

    /**
     * Starts taking the tree of the folder the turn works in, which the tree at the turn's end is compared with (`Chat.lastRun`). Only the orchestrator of a chat is measured
     * (`TurnSnapshots.begin`). Nothing is awaited, here or before the session is read: the order in which runs count their sessions and start, and the moment the session is first
     * read, are as they were. The tree is taken while the agent starts, which takes it seconds; only a message sent into a session that is already running waits for its tree (`hand`).
     */
    private measureStart(runId: string, live: LiveRun): void {
        const { store, runs } = this.deps;
        const run = runs.require(runId);
        const cwd = workingFolder(
            runs.projectOf(run),
            run.chatId ? getChat(store.db, run.chatId) : undefined,
            getRunWork(store.db, runId).cwd
        );

        live.cwd = cwd;
        live.trees = undefined;

        try {
            live.trees = this.snapshots.begin(runId, cwd);
        } catch {
            // A turn is never held up or failed by what it changed in the place: without a snapshot it has no last run, and the turn goes on.
            live.trees = undefined;
        }
    }

    /**
     * The turn was ended on purpose (`interrupt`) and has wound down: its message is closed, its calls are stopped and its session is gone. The run rests as
     * `cancelled` with the reason, which is what the chat's queue waits for to send its next message; the queue is not paused (a Stop pauses it). A run that
     * ended some other way meanwhile (a Stop) stays as it is. When the message is not in the queue any more (the person took it back while the turn ended)
     * nothing is sent, and the run stays at rest until the next message.
     */
    private rest(runId: string): void {
        const { store, runs } = this.deps;

        store.tx(() => {
            if (!isTerminalRunStatus(runs.statusOf(runId))) {
                runs.setStatus(runId, 'cancelled', { reason: STOPPED_TO_SEND_REASON });
            }
        });
    }

    /**
     * What a turn tells the agent: the message stored on the run, then the background work its session lost (`forgetBackground`, `recover`). A turn with
     * neither is a continuation. Nothing is written: the caller does that once the agent has the message, and clears the record of lost work only when
     * `lost` says it was told.
     */
    private composeTurn(run: Run, work: RunWork, ownChat?: Chat) {
        const chat = ownChat ?? (run.chatId ? getChat(this.deps.store.db, run.chatId) : undefined);
        const planChannel = this.deps.agents.planChannel(run.engine);
        const openPlan = !chat?.workflowRunId && hasOpenWorkPlanSteps(run.workPlan) ? run.workPlan : undefined;
        // A thread and a workflow worker are not told these settings (`systemPrompt`).
        const settings = chat && !chat.parentChatId && !chat.workflowRunId ? this.settingsOf(run) : undefined;
        const changed = run.sessionId && work.toldPolicy !== undefined && settings?.key !== work.toldPolicy.key;
        const composed = this.compose(
            work,
            run.engine,
            openPlan,
            planChannel,
            changed ? settings?.message() : undefined
        );
        // A compact turn is the command alone, so a change waits for the turn after it.
        const told: ToldPolicy | undefined =
            settings && !(composed.compact && changed)
                ? {
                      key: settings.key,
                      notice: Boolean(changed || (run.sessionId && work.toldPolicy?.notice)),
                  }
                : undefined;
        return { prompt: composed.prompt, lost: composed.lost, told };
    }

    /** The chat's Autopilot settings as the system prompt has them: the key the run remembers, and the message that tells the agent they changed. */
    private settingsOf(run: Run) {
        const { runs, agents, store } = this.deps;
        const mode = runs.modeOf(run);
        const policy = runs.policyOf(run);
        const autoSync = readGitAutoSync(store.db) && !automationBlocksAutoPush(store.db, run.chatId);
        return {
            key: autopilotPolicyKey(mode, policy, autoSync),
            message: () => autopilotPolicyChanged(mode, policy, autoSync, agents.nativeSubagentsEnabled(run.engine)),
        };
    }

    private compose(
        work: RunWork,
        engine: EngineId,
        openPlan?: WorkPlan,
        planChannel: 'cli' | 'mcp' = 'mcp',
        settingsChanged?: string
    ) {
        // A retry stores the prompt already sent. Strip trailing runtime suffixes so they are not added again.
        const clowdyAttribution = `\n\n${PULL_REQUEST_ATTRIBUTION_TURN}`;
        const storedSuffix = [PROVIDER_ATTRIBUTION_OFF, PROVIDER_ATTRIBUTION_ON, '']
            .map(instruction => (instruction ? `\n\n${instruction}${clowdyAttribution}` : clowdyAttribution))
            .find(suffix => work.nextPrompt?.endsWith(suffix));
        const withoutAttribution = storedSuffix ? work.nextPrompt?.slice(0, -storedSuffix.length) : work.nextPrompt;
        const source = withoutAttribution !== undefined ? stripOpenWorkPlanMessage(withoutAttribution) : undefined;
        // A compact turn is the command alone: work its session lost is told in the turn after it.
        const compact = this.isCompactCommand(engine, source);
        const lostItems = compact || !work.lostBackground?.length ? undefined : work.lostBackground;
        const message =
            [source, lostItems && lostBackgroundMessage(lostItems)].filter(Boolean).join('\n\n') || CONTINUE_MESSAGE;
        const body = !compact && settingsChanged ? `${message}\n\n${settingsChanged}` : message;
        const prompt =
            !compact && openPlan && hasOpenWorkPlanSteps(openPlan)
                ? `${body}\n\n${openWorkPlanMessage(openPlan, planChannel)}`
                : body;

        const delivered = skillAvailable(this.deps.config.systemSkillsDir, 'orchestrate')
            ? prompt
            : withoutEntryLine(prompt);
        const providerAttribution = this.deps.agents.setting(engine, GIT_ATTRIBUTION_SETTING.id)
            ? PROVIDER_ATTRIBUTION_ON
            : PROVIDER_ATTRIBUTION_OFF;

        return {
            prompt: compact ? delivered : `${delivered}\n\n${providerAttribution}${clowdyAttribution}`,
            lost: lostItems !== undefined,
            compact,
        };
    }

    private promptFiles(runId: string, ids: readonly string[]) {
        const run = this.deps.runs.require(runId);
        return ids.map(id => {
            const file = getAttachment(this.deps.store.db, id);
            if (!file || file.projectId !== run.projectId || file.runId !== runId) {
                throw new EngineFailure('A message attachment is unavailable');
            }
            return this.deps.attachments.agentFile(file);
        });
    }

    /**
     * The session is over, and what its agent still had open in the background ended with it: the run stops showing it, and the next turn tells the agent
     * that it is lost. A session that ended on its own had nothing open, so nothing is said.
     */
    private forgetBackground(runId: string, live: LiveRun): void {
        const { store, runs } = this.deps;
        const lost = live.background;

        live.background = undefined;
        clearTimeout(live.backgroundCheckTimer);
        live.backgroundCheckTimer = undefined;
        live.backgroundChecks = undefined;

        if (lost && lost.length > 0) {
            store.tx(() => {
                const previous = getRunWork(store.db, runId).lostBackground ?? [];
                const seen = new Set<string>();
                const combined = [...previous, ...lost].filter(item => {
                    const key = JSON.stringify([item.kind, item.id, item.title]);
                    if (seen.has(key)) return false;
                    seen.add(key);
                    return true;
                });
                setRunWork(store.db, runId, { lostBackground: combined });
                runs.setBackground(runId, []);
            });
        }
    }

    /* ------------------------------ Live-session delivery ----------------------------- */

    /**
     * A message for a run whose session outlived its turn (`runs.resume` put the run back in the queue, and `launch` came here): once the run has a slot
     * the message goes into the live session. Everything stays with the flight that reads the session: this only starts the hand-over.
     */
    private deliver(runId: string, live: LiveRun): void {
        live.delivering = true;
        // The person's message is in the stream already: what the agent says from now on follows it, not the message the agent is in the middle of.
        live.writer?.end();
        live.delivery = this.hand(runId, live)
            .catch(error => {
                console.error(`[clowdy] handing a message to run ${runId} failed: ${errorMessage(error)}`);
                this.refuse(live);
            })
            .finally(() => {
                live.delivering = false;
            });
    }

    private async hand(runId: string, live: LiveRun): Promise<void> {
        const { store, runs } = this.deps;
        const { session, signal } = live;

        if (!session?.send || !signal) {
            this.refuse(live);

            return;
        }

        try {
            await runs.acquireSlot(runId, signal);
        } catch (error) {
            // Stopped while it waited for a slot: the flight ends the session. Anything else leaves the message for a new session.
            if (!signal.aborted && !isTerminalRunStatus(runs.statusOf(runId))) {
                console.warn(`[clowdy] run ${runId} did not get a slot for its message: ${errorMessage(error)}`);
                this.refuse(live);
            }

            return;
        }

        // The session ended while the message waited for its slot: it takes nothing, and the message starts a new one.
        if (!live.lingering) {
            this.refuse(live);

            return;
        }

        const currentRun = runs.require(runId);
        // Refuse the live session only for a new automation step with a different key (never for a person's message after the run ended).
        const nextStepKey = this.automationStepKeyOf(currentRun.chatId);
        if (nextStepKey !== '' && live.automationStepKey !== nextStepKey) {
            this.refuse(live);

            return;
        }

        const work = getRunWork(store.db, runId);
        const { prompt, lost, told } = this.composeTurn(currentRun, work);

        // The session takes a turn: it counts toward `maxProcesses` again (it is running already, so the cap cannot refuse it).
        this.sessions++;
        live.counted = true;

        // The message starts a turn of the live session: the tree before the agent hears it. Waited for before the answer is counted, so a turn the agent starts by itself and ends in the
        // meantime is that turn's end and not taken for the answer to a message that has not gone yet.
        const trees = live.cwd === undefined ? undefined : this.snapshots.begin(runId, live.cwd);

        await trees?.started();

        // The answer is counted before the message goes, since the agent's events can come back before the call returns.
        live.sent = (live.sent ?? 0) + 1;
        live.trees = trees;

        let accepted = false;

        try {
            accepted = await session.send(prompt, this.promptFiles(runId, work.nextAttachments ?? []));
        } catch (error) {
            console.warn(`[clowdy] run ${runId}'s session refused a message: ${errorMessage(error)}`);
        }

        if (!accepted) {
            live.sent--;
            live.trees = undefined;
            this.refuse(live);

            return;
        }

        live.prompt = prompt;
        live.promptAttachments = work.nextAttachments;
        live.delivering = false;
        // The answer to this message is a turn end of its own, whatever the turns before it told.
        live.told = undefined;
        store.tx(() =>
            setRunWork(store.db, runId, {
                nextPrompt: null,
                nextAttachments: null,
                toldPolicy: told,
                ...(lost && { lostBackground: null }),
            })
        );
        this.onTurnStarted(runId);
    }

    /**
     * The live session cannot take the message (it is over, or does not answer): its process ends, so does the background work in it, and the message
     * becomes the next turn of a new session that resumes the conversation, which is told what was lost (`forgetBackground`). The flight does that, with
     * the slot as it is.
     */
    private refuse(live: LiveRun): void {
        live.restart = true;
        live.delivering = false;
        void live.close?.().catch(() => undefined);
    }

    private automationStepKeyOf(chatId: string | undefined): string {
        if (!chatId) return '';
        const chat = getChat(this.deps.store.db, chatId);
        if (!chat?.automationRunId) return '';
        const run = getAutomationRun(this.deps.store.db, chat.automationRunId);
        if (!run || isTerminalAutomationRunState(run.state)) return '';
        return `${chat.automationRunId}:${chat.automationStepId ?? ''}`;
    }

    /**
     * Maps the session's events until the run is done with it; returns the final report. A session usually ends at its first `done`. One whose agent has
     * background work open stays, and what it says after that (the work's progress, a turn it starts by itself, the answer to a message `deliver` hands
     * it) is read from the same iterator until it ends.
     */
    private async consume(
        run: Run,
        session: EngineSession,
        writer: TurnWriter,
        live: LiveRun,
        onPromptProgress?: () => void
    ): Promise<string | undefined> {
        const { runs } = this.deps;
        const native = live.native as NativeAgents;
        const compacting = this.isCompactCommand(run.engine, live.prompt);
        const beforeUsed = compacting ? runs.require(run.id).context?.used : undefined;
        let context: RunContext | undefined;
        let result: string | undefined;
        let answered = false;

        try {
            for await (const event of session) {
                if (this.live.get(run.id) !== live) break;
                if (live.idleLease) {
                    if (live.ended?.aborted || !getRun(this.deps.store.db, run.id)) continue;
                    if (event.type === 'tool' && event.name === 'compact') writer.tool(event);
                    if (event.type === 'context') {
                        context = { used: event.used, size: event.size };
                        runs.setContext(run.id, context, true);
                    }
                    if (event.type === 'usage') runs.addUsage(run.id, event);
                    continue;
                }
                // An adapter can already be yielding an event when another run aborts this turn for a limit.
                if (live.pausedUntil !== undefined && live.ended?.aborted) {
                    throw new EngineFailure('The engine was interrupted by a usage limit');
                }
                const advances =
                    event.type === 'done' ||
                    (event.type === 'text' && event.delta.length > 0 && event.agentId === undefined) ||
                    (event.type === 'thought' && event.delta.length > 0 && event.agentId === undefined) ||
                    (event.type === 'tool' &&
                        event.state === 'running' &&
                        event.agentId === undefined &&
                        !isQuestionTool(event.name));
                if (advances && !live.ended?.aborted && onPromptProgress) {
                    onPromptProgress();
                    onPromptProgress = undefined;
                }
                if (advances && !live.questionPause && runs.statusOf(run.id) === 'waiting_user') {
                    const questionId = runs.prepareLiveQuestion(run.id);
                    if (questionId) {
                        live.questionPause = questionId;
                        live.questionStoppedWork = (live.background?.length ?? 0) > 0;
                        live.interrupted = true;
                        live.turn?.abort();
                        return undefined;
                    }
                }
                if (advances && live.toldPolicy) {
                    setRunWork(this.deps.store.db, run.id, { toldPolicy: live.toldPolicy });
                    live.toldPolicy = undefined;
                }
                switch (event.type) {
                    case 'session':
                        if (!this.didMoveWorkspace(run.id, live)) {
                            runs.setSessionId(
                                run.id,
                                (sessionReconstructionPrefix(run.sessionId) ?? '') + event.sessionId
                            );
                        }
                        writer.heard();
                        break;
                    case 'process':
                        runs.setProcess(
                            run.id,
                            describeProcess({ pid: event.pid, pgid: event.pgid, startedAt: event.startedAt })
                        );
                        break;
                    case 'text':
                        if (event.agentId === undefined) {
                            // Only the agent's words say that what a list lost stayed away: a sub-agent's are its own, and the mark that ends the
                            // agent's open message (the layer ends it when a card is drawn) is no word.
                            if (event.delta !== '') {
                                this.settleFinished(run, live, writer, native);
                            }

                            writer.text(event.delta, event.done, event.messageId);
                        } else {
                            native.stream({ ...event, agentId: event.agentId });
                        }

                        break;
                    case 'thought':
                        if (event.agentId === undefined) {
                            writer.reasoning(event.delta, event.done);
                        } else {
                            native.stream({ ...event, agentId: event.agentId });
                        }

                        break;
                    case 'tool':
                        // `ask_user` shows as a question card instead.
                        if (isQuestionTool(event.name)) {
                            break;
                        }

                        this.deps.onToolCall?.(run, event);

                        if (event.agentId === undefined) {
                            // The card of a sub-agent's call is bookkeeping of the sub-agent that may have just come back, not something the agent did.
                            if (!native.isCard(event.toolCallId)) {
                                this.settleFinished(run, live, writer, native);
                            }

                            const toolEvent =
                                event.name === COMPACT_TOOL &&
                                compacting &&
                                event.state === 'done' &&
                                event.output === undefined &&
                                beforeUsed !== undefined &&
                                context?.used !== undefined &&
                                context.used > 0 &&
                                context.used < beforeUsed
                                    ? {
                                          ...event,
                                          output: JSON.stringify({ preTokens: beforeUsed, postTokens: context.used }),
                                      }
                                    : event;

                            // The call of a command the person stopped ends failed with whatever the agent says about the kill: it was stopped, as a Stop of the run reads.
                            writer.tool(
                                toolEvent.state === 'error' && live.stopped?.has(toolEvent.toolCallId)
                                    ? {
                                          ...toolEvent,
                                          error: STOPPED_TOOL,
                                          errorMessage: STOPPED_TOOL_MESSAGE,
                                      }
                                    : toolEvent
                            );
                        } else {
                            native.stream({ ...event, agentId: event.agentId });
                        }

                        break;
                    case 'subagent':
                        native.state(event);
                        break;
                    case 'limit':
                        this.onLimit(run, parseLimit(event));
                        break;
                    case 'usage':
                        runs.addUsage(run.id, event);
                        break;
                    case 'context':
                        context = { used: event.used, size: event.size };
                        runs.setContext(run.id, context);
                        break;
                    case 'work_plan':
                        runs.setWorkPlan(run.id, event.plan);
                        break;
                    case 'background':
                        this.onBackground(run, live, writer, native, event.items, event.calls);
                        break;
                    case 'done': {
                        const sessionId = runs.require(run.id).sessionId;
                        const prefix = sessionReconstructionPrefix(sessionId);
                        if (
                            !this.didMoveWorkspace(run.id, live) &&
                            prefix &&
                            sessionId &&
                            sessionId.length > prefix.length
                        ) {
                            runs.setSessionId(run.id, sessionId.slice(prefix.length));
                        }
                        live.promptSuggestion = event.promptSuggestion ?? event.latePromptSuggestion;
                        result =
                            writer.chatReplies &&
                            event.result !== undefined &&
                            assistantPresentation(event.result, true).presentation === 'progress'
                                ? undefined
                                : event.result;
                        answered = true;
                        this.settleFinished(run, live, writer, native);

                        // The number shown after a turn is the last one it reported, whatever the throttle skipped on the way.
                        if (context) {
                            runs.setContext(run.id, context, true);
                        }

                        if (!(await this.onDone(run, live, session, writer, native, { ...event, result }))) {
                            return result;
                        }

                        break;
                    }

                    case 'error':
                        throw new EngineFailure(event.message, event.retryable, event.code, event.resetsAt);
                }
            }

            // After an answer the iterator ends when the agent has nothing open any more, or its process is gone. Cut short by a Stop, a daemon stop or a
            // limit, or while an answer is still owed, it is not the end of the work.
            if (answered && !live.sent && !live.ended?.aborted) {
                return result;
            }

            throw new EngineFailure('The engine ended without a result');
        } finally {
            // However the turn ended (a result, a failure, a cancel, an engine that threw), the number shown afterwards is the last one it reported,
            // whatever the throttle skipped on the way, and what the last list lost is gone for good.
            if (context && this.live.get(run.id) === live && getRun(this.deps.store.db, run.id)) {
                runs.setContext(run.id, context, true);
            }

            if (getRun(this.deps.store.db, run.id)) this.settleFinished(run, live, writer, native);

            // Nothing more can be handed to a session that is over.
            live.lingering = false;
        }
    }

    /**
     * A `background` snapshot: the run keeps it, and the sub-agents that follow it hear of it. An item that left it is finished only once something else
     * happens (`settleFinished`): a sub-agent that stops and is woken at once by a command of its own is out of the list and back in it within a
     * millisecond, and that is the same item, not one that finished twice. Two things do not wait for the agent to do something: a command the person
     * stopped, which nothing can bring back, and, for an agent that starts no turn to report work that ended, the last item leaving (`reportEnd`).
     */
    private onBackground(
        run: Run,
        live: LiveRun,
        writer: TurnWriter,
        native: NativeAgents,
        items: BackgroundItem[],
        calls?: string[]
    ): void {
        const { store, runs } = this.deps;
        const finishing = live.finishing ?? new Map<string, BackgroundItem>();

        for (const known of live.background ?? []) {
            if (!items.some(item => item.id === known.id)) {
                finishing.set(known.id, known);
            }
        }

        for (const item of items) {
            finishing.delete(item.id);
        }

        live.finishing = finishing;
        const now = performance.now();
        live.backgroundChecks = new Map(
            items
                .filter(item => item.kind === 'command')
                .map(item => [item.id, live.backgroundChecks?.get(item.id) ?? { since: now }])
        );
        live.background = items;
        live.calls = calls;
        native.background(items);
        store.tx(() => runs.setBackground(run.id, items));
        this.reportEnd(run, live, writer, native, items);
        this.checkBackgroundCommands(run.id, live);
    }

    /** Ask once per command in the live session, after the chat has returned to waiting for background work. */
    private checkBackgroundCommands(runId: string, live: LiveRun): void {
        clearTimeout(live.backgroundCheckTimer);
        live.backgroundCheckTimer = undefined;

        if (
            !live.lingering ||
            !live.session?.send ||
            live.ended?.aborted ||
            live.sent ||
            live.delivering ||
            !live.backgroundChecks?.size ||
            getRunStatus(this.deps.store.db, runId) !== 'waiting_background'
        ) {
            return;
        }

        const now = performance.now();
        const threshold = this.deps.config.timings.backgroundCommandCheckMs ?? 15 * 60_000;
        const due: { item: BackgroundItem; elapsedMs: number }[] = [];
        let next = Infinity;

        for (const item of live.background ?? []) {
            if (item.kind !== 'command') continue;
            const check = live.backgroundChecks.get(item.id);
            if (!check || check.notified || live.stopped?.has(item.id)) continue;

            const elapsedMs = now - check.since;
            if (elapsedMs >= threshold) {
                check.notified = true;
                due.push({ item, elapsedMs });
            } else {
                next = Math.min(next, threshold - elapsedMs);
            }
        }

        if (due.length > 0) {
            this.tell(runId, live, longBackgroundCommandsMessage(due), () => {
                // The last command may have ended while the agent was deciding whether to take the check-in.
                const { writer, native, background } = live;
                const run = getRun(this.deps.store.db, runId);
                if (writer && native && run && background) this.reportEnd(run, live, writer, native, background);
                this.checkBackgroundCommands(runId, live);
            });
        } else if (Number.isFinite(next)) {
            live.backgroundCheckTimer = setTimeout(() => this.checkBackgroundCommands(runId, live), Math.ceil(next));
            live.backgroundCheckTimer.unref();
        }
    }

    /**
     * What the items that just left the list ask of the runtime before the agent does anything. Commands the person stopped are over for good, so the stream
     * says so now. For an agent that starts no turn of its own to report work that ended (`EngineSession.wakesOnBackgroundEnd`), the last item leaving while the
     * session is idle is the moment nothing else will come: the stream notes are written and the agent gets one note through `send`, so it reports in a turn
     * of that note's own. Not while a turn runs or a message of ours is on its way, not after a Stop, and not for what the person stopped alone: the agent
     * heard of that when the person did it.
     */
    private reportEnd(
        run: Run,
        live: LiveRun,
        writer: TurnWriter,
        native: NativeAgents,
        items: BackgroundItem[]
    ): void {
        const lost = [...(live.finishing?.values() ?? [])];

        if (lost.length === 0) {
            return;
        }

        if (lost.every(item => live.stopped?.has(item.id))) {
            this.settleFinished(run, live, writer, native);

            return;
        }

        if (
            items.length > 0 ||
            !live.session?.wakesOnBackgroundEnd ||
            !live.lingering ||
            live.sent ||
            live.delivering ||
            live.ended?.aborted
        ) {
            return;
        }

        if (this.deps.runs.statusOf(run.id) !== 'waiting_background') {
            return;
        }

        const told = this.settleFinished(run, live, writer, native).filter(
            ({ item, stopped }) => !stopped || item.kind === 'subagent'
        );

        if (told.length > 0) {
            this.tell(run.id, live, backgroundEndedMessage(told));
        }
    }

    /**
     * What a snapshot lost stayed away, because the agent did something after it (an answer, a call of its own, the end of the turn or of the session):
     * a note names each item, after what the agent said so far, and the sub-agents of those items end. An open progress update can finish after the note.
     * What a sub-agent says or does is not a change to its item, which may come back. Gives the items it wrote a note for, and whether the person stopped each.
     */
    private settleFinished(
        run: Run,
        live: LiveRun,
        writer: TurnWriter,
        native: NativeAgents
    ): { item: BackgroundItem; stopped: boolean }[] {
        const { store, runs } = this.deps;
        const finished = [...(live.finishing?.values() ?? [])];

        if (finished.length === 0) {
            return [];
        }

        live.finishing?.clear();
        native.settle();

        return store.tx(() => {
            writer.beforeBackgroundNote();

            return finished.map(item => {
                // An item that the person stopped did not finish.
                const stopped =
                    live.stopped?.has(item.id) === true || (item.kind === 'subagent' && native.wasStopped(item));

                runs.note(run.id, backgroundNote(item, stopped));

                return { item, stopped };
            });
        });
    }

    /**
     * A `done`. Returns whether the session stays open for the background work its agent still has, which the iterator goes on being read for; `false` ends
     * it, and the run settles as the turn's result decides. A turn the agent started by itself (the session waits, and no message of ours is out) ends
     * with its own `done` and leaves the run waiting as it was; the answer to a message sent into the session, like the session's first turn, is what
     * decides between waiting on and settling.
     */
    private async onDone(
        run: Run,
        live: LiveRun,
        session: EngineSession,
        writer: TurnWriter,
        native: NativeAgents,
        { result, awaitingBackgroundReport }: Extract<EngineEvent, { type: 'done' }>
    ): Promise<boolean> {
        const moved = this.didMoveWorkspace(run.id, live);
        this.deps.runs.withdrawQuestion(run.id);
        writer.end();
        if (!moved) {
            this.markPoint(run, live, writer);
        }

        const pending = live.sent ?? 0;
        if (pending > 0) {
            live.sent = pending - 1;
            // The agent can answer before the hand-over has written down that it has the message: settling comes after.
            await live.delivery;
            // A user message can already be on its way while the agent wraps up a runtime check-in.
            if (live.sent) return true;
        }

        // Before the run's status changes, so the chat has what the turn changed by the time the app sees the run at rest.
        if (!moved && !this.stopping.signal.aborted) await live.trees?.end();

        if (!moved && live.lingering && pending === 0) {
            writer.finish(undefined, this.openTasks(live));
            native.finish(undefined, true);

            // The run waits on as it was, and the turn has ended all the same; a Stop that ended the run meanwhile made it no turn end.
            const current = this.deps.runs.require(run.id);

            if (current.status === 'waiting_background') {
                this.deps.store.tx(() => this.turnEnded(current, live, result, awaitingBackgroundReport));
            }

            this.checkBackgroundCommands(run.id, live);

            return true;
        }

        // Only a chat's orchestrator waits; a run with no chat ends its session here, as does an agent that cannot take another prompt.
        const waits =
            !moved &&
            run.role === 'orchestrator' &&
            run.chatId !== undefined &&
            !live.ended?.aborted &&
            typeof session.send === 'function' &&
            ((live.background?.length ?? 0) > 0 || awaitingBackgroundReport);

        if (!waits) {
            const chat = run.chatId ? getChat(this.deps.store.db, run.chatId) : undefined;
            const canRetain =
                !moved &&
                run.engine === 'claude' &&
                run.role === 'orchestrator' &&
                chat &&
                chat.archivedAt === undefined &&
                !chat.workflowRunId &&
                !live.ended?.aborted &&
                !this.isCompactCommand(run.engine, live.prompt) &&
                session.retainIdle?.();
            if (canRetain) {
                live.idleLease = true;
                this.idleLeases.set(run.id, live);
                live.idleTimer = setTimeout(() => live.turn?.abort(), 60 * 60_000);
                live.idleTimer.unref();
                this.settle(run.id, live, result);
                writer.finish();
                return true;
            }
            return false;
        }

        // Set before the status changes: the commit's callbacks (the chat's queue hands the next message over) already find a session that takes it.
        live.lingering = true;

        if (live.counted) {
            this.sessions--;
            live.counted = false;
        }

        if (!this.settle(run.id, live, result, true)) {
            live.lingering = false;

            return false;
        }

        writer.finish(undefined, this.openTasks(live));
        this.checkBackgroundCommands(run.id, live);

        return true;
    }

    /**
     * A turn ended at a `done`: its final message, when it ended the turn and the agent gave an id for it, becomes the turn's rewind point (`markRewindPoint`),
     * which is what the session can be cut at. Every turn end gets its own, a turn the agent started by itself included; a failed or stopped turn never reaches
     * here, so it has none. The agent's compact command is no turn of the conversation: what it says is a report, and the session after it is not the one
     * the point was said in.
     */
    private markPoint(run: Run, live: LiveRun, writer: TurnWriter): void {
        const point = writer.takePoint();

        if (point && !this.isCompactCommand(run.engine, live.prompt)) {
            markRewindPoint(this.deps.store, run.id, point.seq, point.ref);
        }
    }

    /**
     * The calls of the turn that are background work the session waits for (a `Workflow`, the call that started a sub-agent that goes on, the call of a
     * command that outlived the turn when the agent keeps it running): they run on after the turn, so the turn's end does not fail them.
     */
    private openTasks(live: LiveRun): ReadonlySet<string> {
        return new Set([
            ...(live.background ?? []).filter(item => item.kind === 'task').map(item => item.id),
            ...(live.calls ?? []),
            ...(live.native?.openCalls() ?? []),
        ]);
    }

    /* ----------------------------- Limits and retries ---------------------------- */

    /** A subscription signal. A warning makes the engine run fewer runs at once; a rejection stops it and every live run of it until the reset. */
    private onLimit(run: Run, signal: LimitSignal): void {
        const { store, runs } = this.deps;
        const { limits } = runs;

        if (signal.status === 'warning') {
            limits.warn(run.engine);

            return;
        }

        const wasPaused = limits.pausedUntil(run.engine) !== undefined;
        const until = limits.pause(run.engine, signal.resetsAt);
        const now = limits.now();

        if (!wasPaused) {
            const far = until - now > 24 * 3_600_000;

            store.tx(() =>
                store.emit(run.projectId, {
                    type: 'notice',
                    level: far ? 'error' : 'warn',
                    textMessage: {
                        key: far ? 'daemon_limit_far' : 'daemon_limit_retry',
                        values: { engine: engineName(run.engine, this.deps.agents), until },
                    },
                    text: `${engineName(run.engine, this.deps.agents)} reached its usage limit${far ? ` and is paused until ${formatMoment(until, now)}, more than a day from now` : `; its runs will retry at ${formatMoment(until, now)}`}`,
                })
            );
        }

        for (const [runId, live] of this.live) {
            // A run that waits for an answer or a slot is not using the engine; the scheduler holds it until the reset.
            if (live.engine !== run.engine) continue;
            const current = runs.require(runId);

            if (live.session && current.status === 'running') {
                live.pausedUntil = until;
                live.turn?.abort();
            } else if (current.status === 'blocked' && current.usageLimitUntil !== undefined) {
                runs.setStatus(runId, 'blocked', {
                    reason: `${engineName(run.engine, this.deps.agents)} is at its usage limit; retrying at ${formatMoment(until, now)}`,
                    usageLimitUntil: until,
                });
            }
        }
    }

    /** Parks the run `blocked` until the reason to wait is over, and sets up the message that continues it. */
    private async waitToRetry(runId: string, live: LiveRun, retry: Wait, signal: AbortSignal): Promise<void> {
        const { store, runs } = this.deps;
        const run = runs.require(runId);
        const now = runs.limits.now();
        const until = retry.kind === 'limit' ? (runs.limits.pausedUntil(run.engine) ?? retry.until) : undefined;

        // A compact turn is its command and nothing else (`chat.compact`); nothing was compacted, so a "continue" would have the agent resume work that does not exist.
        const compacting = this.isCompactCommand(run.engine, live.prompt);

        store.tx(() => {
            // Without a session there is nothing to continue: the turn starts again from its own message.
            setRunWork(store.db, runId, {
                nextPrompt: run.sessionId && !compacting ? CONTINUE_MESSAGE : live.prompt,
                nextAttachments: run.sessionId && !compacting ? null : (live.promptAttachments ?? null),
            });
            runs.setStatus(runId, 'blocked', {
                usageLimitUntil: until,
                reason:
                    retry.kind === 'limit'
                        ? `${engineName(run.engine, this.deps.agents)} is at its usage limit; retrying at ${formatMoment(until!, now)}`
                        : `${engineName(run.engine, this.deps.agents)} is busy (${firstLine(retry.message)}); trying again in ${Math.ceil(retry.delayMs / 1000)} s`,
            });
        });

        if (retry.kind === 'limit') {
            await runs.limits.untilResumed(run.engine, signal, runId);
        } else {
            await sleep(retry.delayMs, signal);
        }
    }

    /* ---------------------------------- Settling --------------------------------- */

    /**
     * The turn ended normally: the run succeeds with the turn's result, unless `lingers`: the agent still has background work open and its session stays,
     * so the run waits in `waiting_background` and keeps the sub-agents that the work includes. Returns whether the run waits with its session open.
     */
    private settle(runId: string, live: LiveRun, result: string | undefined, lingers = false): boolean {
        const { store, runs } = this.deps;

        return store.tx(() => {
            live.native?.finish(undefined, lingers);

            if (isTerminalRunStatus(runs.statusOf(runId))) {
                return false;
            }

            if (lingers) {
                const run = runs.setStatus(runId, 'waiting_background', { reason: BACKGROUND_REASON });
                this.turnEnded(run, live, result, !run.background?.length);

                return true;
            }

            const { told } = live;
            if (this.didMoveWorkspace(runId, live)) {
                const current = runs.require(runId);
                forgetRewindPoints(store, current);
                if (sessionReconstructionPrefix(current.sessionId) !== MOVED_SESSION_PREFIX) {
                    runs.setSessionId(runId, MOVED_SESSION_PREFIX);
                }
            }
            // Capture the reply before another turn can add a newer user message to the run's history.
            let reply = result;
            if (!reply?.trim() && !this.isCompactCommand(runs.require(runId).engine, live.prompt)) {
                reply = lastTurnText(store.db, runId);
            }
            const run = runs.setStatus(runId, 'succeeded', { result: reply });
            if (
                live.promptSuggestion &&
                run.chatId &&
                run.finishedAt !== undefined &&
                !getChat(store.db, run.chatId)?.queue?.length
            ) {
                store.rememberPromptSuggestion(runId, run.finishedAt, live.promptSuggestion);
            } else if (live.promptSuggestion && typeof live.promptSuggestion !== 'string') {
                live.promptSuggestion.cancel();
            }

            // A session that ends after a `done` that was told already (it waited for background work) is no new turn end. It is told once more only when
            // that `done` left work open, so the parent learns that no report is coming.
            if (!told || told.open) {
                this.turnEnded(run, live, result);
            }

            return false;
        });
    }

    /**
     * A turn of `run` ended at a `done` (`settle`, or `onDone` for a turn the agent started by itself): `onTurnEnd` records it inside the transaction,
     * with the turn's final text: the engine's result, else the turn's last message (`lastTurnText`, after the turn told before it in this
     * session: a turn the agent started answers no message), read now, before the chat's queue can give the run its next message. A turn that says nothing
     * and leaves nothing open has nothing to tell, unless the turn told before it left work open: the thread is done then, with no report. The agent's
     * compact command only compacted the context: it is not told.
     */
    private turnEnded(run: Run, live: LiveRun, result: string | undefined, awaitingBackgroundReport = false): void {
        const { store } = this.deps;

        // The next report or the session's end will tell the parent. An empty list here would look like a finished thread.
        if (awaitingBackgroundReport) {
            if (live.told) live.told.open = true;
            return;
        }

        if (this.isCompactCommand(run.engine, live.prompt)) {
            return;
        }

        const open = run.status === 'waiting_background' && (run.background?.length ?? 0) > 0;
        const text = result?.trim() || lastTurnText(store.db, run.id, live.told?.seq);
        // A completed assistant message, not a streamed update or the empty closure of a lingering session.
        const answer = lastTurnText(store.db, run.id, live.told?.seq);
        const lastItem = store.db
            .query(`
            SELECT json_extract(body, '$.kind') AS kind, seq FROM stream_items
            WHERE run_id = ? AND json_extract(body, '$.kind') NOT IN ('note', 'reasoning')
            ORDER BY seq DESC LIMIT 1
        `)
            .get(run.id) as { kind: string; seq: number } | null;
        if (
            run.chatId &&
            answer &&
            run.role === 'orchestrator' &&
            lastItem?.kind === 'assistant' &&
            lastItem.seq > (live.told?.seq ?? 0)
        ) {
            const descendants = store.db
                .query(`
                WITH RECURSIVE tree(id) AS (
                    SELECT id FROM chats WHERE parent_chat_id = ? AND archived_at IS NULL
                    UNION ALL
                    SELECT c.id FROM chats c JOIN tree ON c.parent_chat_id = tree.id WHERE c.archived_at IS NULL
                )
                SELECT 1 FROM runs WHERE archived_at IS NULL
                  AND status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
                  AND (parent_run_id IS NOT NULL AND root_run_id = ? OR chat_id IN (SELECT id FROM tree))
                LIMIT 1
            `)
                .get(run.chatId, run.id);
            if (descendants) {
                const reply = { id: crypto.randomUUID(), at: Date.now(), runId: run.id };
                store.db
                    .query('UPDATE chats SET intermediate_reply = ? WHERE id = ?')
                    .run(JSON.stringify(reply), run.chatId);
                const chat = getChat(store.db, run.chatId);
                if (chat) store.emit(chat.projectId, { type: 'chat.upserted', chat });
            }
        }
        const tells = text !== undefined || open || live.told?.open === true;

        const told = { open, seq: nextSeq(store.db, run.id) - 1 };

        if (tells) {
            this.onTurnEnd(run, text);
        }
        live.told = told;
    }

    private fail(runId: string, error: unknown): void {
        const { store, runs } = this.deps;
        const message = errorMessage(error);
        // The engine's class of the failure stays on the run, so the app can offer what fixes it (Compact for a context that overflowed).
        const failureCode = error instanceof EngineFailure ? error.code : undefined;

        store.tx(() => {
            if (isTerminalRunStatus(runs.statusOf(runId))) {
                return;
            }

            appendItem(store, runId, { kind: 'error', text: message });
            runs.setStatus(runId, 'failed', { error: message, ...(failureCode !== undefined && { failureCode }) });
        });
    }
}

/**
 * The context choice of a delegated chat's snapshot for the agent its run is on (`EngineStartOptions.roleContext`): the role's policy, which the
 * engine applies wherever the agent supports it, and the legacy choice the role, or a role above it, saved for that agent. A legacy choice for another
 * agent does not apply to this one. Absent when nothing is left out.
 */
export function roleContextFor(
    engine: string,
    context: ContextRecord | undefined,
    policy: ContextPolicyRecord | undefined
): RoleContextChoice | undefined {
    const own = context && Object.hasOwn(context, engine) ? context[engine] : undefined;
    const leavesSkills = own?.skillCatalog === false;
    const servers = Array.isArray(own?.mcpServers) ? own.mcpServers : undefined;
    const common = mergeContextPolicy(policy);
    if (!leavesSkills && !servers && !common) return undefined;
    return {
        agent: engine,
        ...((leavesSkills || servers) && {
            context: { ...(leavesSkills && { skillCatalog: false }), ...(servers && { mcpServers: [...servers] }) },
        }),
        ...(common && { policy: common }),
    };
}
