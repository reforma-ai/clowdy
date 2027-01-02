import {
    chatModeForAutopilotLevel,
    isTerminalRunStatus,
    mainFolder,
    normalizeAutopilotPolicy,
    replaceQuoteTokens,
    resolveAutopilotPolicy,
} from '@clowdy/protocol';

import {
    type ActorContext,
    type ChatOwner,
    canAccessProject,
    getChatOwner,
    getWorkflowRunOwner,
    isOwnerVisible,
} from '../actor';
import { chatsListingImagesOf } from '../db/chatOutputs';
import {
    clearSideChat,
    deleteChatAndRuns,
    detachChat,
    getChat,
    getChatLastRun,
    listChatDescendants,
    runsOfChat,
    upsertChat,
} from '../db/chats';
import { effectiveAutopilotProfiles } from '../db/projects';
import { getWorkflowRun } from '../db/workflowRuns';
import { chatsOfWorkspace, deleteWorkspace, getWorkspace, toChatWorkspace } from '../db/workspaces';
import { conflict, invalid, notFound } from '../errors';
import { newId } from '../ids';
import { applyAgentChoice } from './agentChoice';
import { requireProject } from './projects';
import {
    assertChatAvailable,
    assertNoPendingChatChange,
    createWorkspace,
    inheritWorkspace,
    isStandaloneWorktree,
} from './workspaces';

import type {
    AutopilotPolicy,
    Chat,
    ChatMode,
    ChatWorkspace,
    ChatWorktreeChoice,
    EngineId,
    Project,
    ProjectFolder,
    QuoteReference,
    Run,
} from '@clowdy/protocol';
import type { AttachmentsService } from '../attachments/service';
import type { Config } from '../config';
import type { Store } from '../store';
import type { RepositoryFacts } from './workspaces';

export const DEFAULT_CHAT_TITLE = 'New chat';

const TITLE_LENGTH = 60;

/** A title from a text: its first line, cut at `TITLE_LENGTH` characters. */
export function titleFrom(text: string): string {
    const line = text.split('\n')[0].trim();

    return line.length > TITLE_LENGTH ? `${line.slice(0, TITLE_LENGTH - 1)}…` : line;
}

interface TitleMessage {
    text: string;
    attachments?: readonly { name: string }[];
    quotes?: readonly QuoteReference[];
}

/**
 * Prefer the person's request to any web links pasted before it. If there is no request after the links, keep the first link; if there is no text,
 * use the first attachment's name.
 */
export function firstWords({ text, attachments, quotes }: TitleMessage): string {
    const resolved = quotes?.length ? replaceQuoteTokens(text, quotes) : text;
    const message = resolved.trimStart();
    const request = message.replace(/^(?:(?:<https?:\/\/[^\s<>]+>|(?:https?:\/\/|www\.)[^\s<>]+)(?:\s+|$))+/i, '');

    return titleFrom(request || message || attachments?.[0]?.name || '');
}

/** Titles made before leading links were skipped remain eligible for a generated title or a first-message edit. */
export function isFirstWords(title: string, message: TitleMessage): boolean {
    return title === firstWords(message) || title === titleFrom(message.text || message.attachments?.[0]?.name || '');
}

export function requireChat(store: Store, chatId: string, actor?: ActorContext): Chat {
    const chat = getChat(store.db, chatId);

    if (!chat) {
        throw notFound('Chat', chatId);
    }

    if (actor && (!canAccessProject(actor, chat.projectId) || !isOwnerVisible(getChatOwner(store.db, chatId), actor))) {
        throw notFound('Chat', chatId);
    }

    return chat;
}

/**
 * Writes the chat and publishes it. A chat that works in a worktree is published with the worktree as it is now: the copy the caller holds may be older than
 * the turn that made the worktree ready. It is published with the latest turn's changes as the daemon holds them (`Chat.lastRun`, which no save writes), for the same reason.
 */
export function saveChat(store: Store, chat: Chat, owner?: ChatOwner, creationRequestId?: string): Chat {
    const record = chat.workspace && getWorkspace(store.db, chat.workspace.id);
    const { lastRun: _held, ...rest } = chat;
    const lastRun = getChatLastRun(store.db, chat.id);
    const saved: Chat = {
        ...(record ? { ...rest, workspace: toChatWorkspace(record) } : rest),
        ...(lastRun && { lastRun }),
    };

    upsertChat(store.db, saved, owner);
    const current = getChat(store.db, saved.id)!;
    store.emit(current.projectId, { type: 'chat.upserted', chat: current, creationRequestId });

    return current;
}

export interface ChatChoice {
    engine?: EngineId;
    model?: string;
    effort?: string;
    fast?: boolean;
}

/** What a run runs on, as the chat that started it records it, so the chat shows what really ran (the project's defaults included). */
export function choiceOf(run: Run): ChatChoice {
    return {
        engine: run.engine,
        ...(run.model && { model: run.model }),
        ...(run.effort && { effort: run.effort }),
        ...(run.fast && { fast: true }),
    };
}

/** What a new chat may be given beyond its title, mode and agent. */
export interface NewChat extends ChatChoice {
    projectId: string;
    /** Correlates the creation event with the client command before its response arrives. */
    creationRequestId?: string;
    sideChat?: boolean;
    /** The id the chat is to have, when its caller needs it before the chat exists (a branch named after the chat); made when absent. */
    id?: string;
    title?: string;
    mode?: ChatMode;
    autopilotPolicy?: AutopilotPolicy;
    /** Makes the chat a thread of that chat (an agent of it started this one), which the caller has checked. */
    parentChatId?: string;
    delegationRole?: Chat['delegationRole'];
    /** The folder of the project the chat works in, which must be one of its folders; without it the chat follows the main folder. */
    folderId?: string;
    /**
     * The worktree the chat works in (`createWorkspace`): a new one its first turn makes, or one that exists. It needs `workspaces` too, for the folder of the
     * worktree to be made into a path. The chat then has the folder the worktree is a checkout of, the main folder's own id when none was named, so it stays
     * with it whichever folder the project makes main later.
     */
    workspace?: ChatWorktreeChoice;
    /** What was read of the folder's repository for `workspace` before the transaction (`readRepository`), so no git runs inside it; a `workspace` needs it. */
    repository?: RepositoryFacts;
    /** The worktree of another chat, taken as it is (the same row): a thread's, a fork's. */
    workspaceId?: string;
    /**
     * Marks the chat as a worker of that workflow run, which must exist and be the project's, for the call `workflowCall` (both or neither). A worker is a thread of
     * the chat that started the run (`parentChatId`), made like any thread; the marker only tells it from the threads an agent started.
     */
    workflowRunId?: string;
    workflowCall?: number;
    /** Automation run and step owning this chat. */
    automationRunId?: string;
    automationStepId?: string;
    /** Non-owner identity recorded when a team member creates a chat on an enrolled machine. */
    owner?: ChatOwner;
}

/** The folder of the project a new chat works in: the one named, which has to be one of the project's (`invalid` otherwise), else the main folder. */
export function chatFolder(project: Project, folderId: string | undefined): ProjectFolder {
    if (folderId === undefined) {
        return mainFolder(project);
    }

    const folder = project.folders.find(candidate => candidate.id === folderId);

    if (!folder) {
        throw invalid(`Folder ${folderId} does not belong to space ${project.id}`);
    }

    return folder;
}

/**
 * A new chat. A chat that is given a worktree is checked against what was read of the repository (`input.repository`), and nothing is made on the disk: the
 * worktree is made by its first turn.
 */
export function createChat(store: Store, input: NewChat, workspaces?: Pick<Config, 'workspacesDir'>): Chat {
    return store.tx(() => {
        const project = requireProject(store, input.projectId);

        if (input.parentChatId) assertChatAvailable(store, input.parentChatId);

        if ((input.workflowRunId === undefined) !== (input.workflowCall === undefined)) {
            throw invalid('A workflow worker is given its run and its call together');
        }

        if (input.workflowRunId !== undefined) {
            if (!Number.isInteger(input.workflowCall) || input.workflowCall! < 0) {
                throw invalid('A workflow call is numbered from 0');
            }

            if (getWorkflowRun(store.db, input.workflowRunId)?.projectId !== input.projectId) {
                throw notFound('Workflow run', input.workflowRunId);
            }
        }

        if (input.folderId !== undefined) {
            chatFolder(project, input.folderId);
        }

        if (input.workspace && input.workspaceId) {
            throw invalid('A chat is given a new worktree or the worktree of another chat, not both');
        }

        const id = input.id ?? newId('cht');
        const owner =
            input.owner ??
            (input.parentChatId
                ? getChatOwner(store.db, input.parentChatId)
                : input.workflowRunId !== undefined
                  ? getWorkflowRunOwner(store.db, input.workflowRunId)
                  : undefined);
        let workspace: ChatWorkspace | undefined;

        if (input.workspace) {
            if (!workspaces || !input.repository) {
                throw new Error(
                    'createChat needs the workspaces folder and what was read of the repository to make a worktree'
                );
            }

            workspace = createWorkspace(store, workspaces, {
                project,
                chatId: id,
                folderId: input.folderId,
                choice: input.workspace,
                repository: input.repository,
                owner,
            });
        } else if (input.workspaceId) {
            workspace = inheritWorkspace(store, project, input.workspaceId, input.folderId, owner);
        }

        const folderId = workspace?.folderId ?? input.folderId;
        const now = Date.now();
        const profiles = effectiveAutopilotProfiles(store.db, input.projectId);
        const fallbackMode: ChatMode = 'autopilot';
        const isThreadOrWorker = Boolean(input.parentChatId || input.workflowRunId !== undefined);
        const autopilotPolicy = input.autopilotPolicy
            ? input.automationRunId !== undefined
                ? (normalizeAutopilotPolicy(input.autopilotPolicy) ?? input.autopilotPolicy)
                : resolveAutopilotPolicy(
                      input.autopilotPolicy,
                      chatModeForAutopilotLevel(input.autopilotPolicy.level),
                      profiles
                  )
            : !isThreadOrWorker
              ? resolveAutopilotPolicy(undefined, input.mode ?? fallbackMode, profiles)
              : undefined;
        const mode = autopilotPolicy ? chatModeForAutopilotLevel(autopilotPolicy.level) : (input.mode ?? fallbackMode);

        return saveChat(
            store,
            {
                id,
                projectId: input.projectId,
                ...(input.sideChat && { sideChat: true }),
                title: input.title?.trim() || DEFAULT_CHAT_TITLE,
                mode,
                ...(autopilotPolicy && { autopilotPolicy }),
                ...(input.engine && { engine: input.engine }),
                ...(input.model && { model: input.model }),
                ...(input.effort && { effort: input.effort }),
                ...(input.fast && { fast: true }),
                ...(input.parentChatId && { parentChatId: input.parentChatId }),
                ...(input.delegationRole && { delegationRole: input.delegationRole }),
                ...(input.workflowRunId !== undefined && {
                    workflowRunId: input.workflowRunId,
                    workflowCall: input.workflowCall,
                }),
                ...(input.automationRunId !== undefined && {
                    automationRunId: input.automationRunId,
                    ...(input.automationStepId !== undefined && { automationStepId: input.automationStepId }),
                }),
                ...(folderId && { folderId }),
                ...(workspace && { workspace }),
                createdAt: now,
                updatedAt: now,
            },
            owner,
            input.creationRequestId
        );
    });
}

/* ------------------------------- Thread tree ------------------------------ */

/**
 * The chats above `chat`, its parent first and its root chat last; none for a chat the person made. A thread's parent is set when the thread is made, to
 * a chat that exists, so the chain cannot loop; the walk stops at a chat it has seen all the same, and at a parent that is gone.
 */
export function parentChain(store: Store, chat: Chat): Chat[] {
    const chain: Chat[] = [];
    const seen = new Set([chat.id]);
    let parentId = chat.parentChatId;

    while (parentId && !seen.has(parentId)) {
        const parent = getChat(store.db, parentId);

        if (!parent) {
            break;
        }

        chain.push(parent);
        seen.add(parent.id);
        parentId = parent.parentChatId;
    }

    return chain;
}

/** The chat at the top of `chat`'s thread tree: the chat the person made, which is `chat` itself for a chat that is no thread. */
export function rootChatOf(store: Store, chat: Chat): Chat {
    return parentChain(store, chat).at(-1) ?? chat;
}

/** How deep `chat` is in its thread tree: a chat the person made is 1, its thread 2, a thread of that thread 3. */
export function chatDepth(store: Store, chat: Chat): number {
    return parentChain(store, chat).length + 1;
}

/** Whether `chat` is below `ancestorId`: a thread of it, or a thread of one of its threads. A chat is not below itself. */
export function isBelow(store: Store, ancestorId: string, chat: Chat): boolean {
    return parentChain(store, chat).some(parent => parent.id === ancestorId);
}

/** Whether two chats belong to the same thread tree: they have the same root chat. */
export function inSameTree(store: Store, a: Chat, b: Chat): boolean {
    return rootChatOf(store, a).id === rootChatOf(store, b).id;
}

/**
 * The chat and every chat below it, a parent before its threads, once every run of them is over (one in `waiting_background` is not): refuses otherwise,
 * naming the thread at work when it is not `chat` itself, the one the person acts on.
 */
export function stoppedSubtree(store: Store, chat: Chat): Chat[] {
    const chats = [chat, ...listChatDescendants(store.db, chat.id).map(entry => entry.chat)];
    const busy = chats.find(candidate =>
        runsOfChat(store.db, candidate.id).some(run => !isTerminalRunStatus(run.status))
    );

    if (busy?.id === chat.id) {
        throw conflict('The agents of this chat are still working. Stop the chat first.');
    }

    if (busy) {
        throw conflict(`The thread "${busy.title}" below this chat is still working. Stop it first.`);
    }

    return chats;
}

/**
 * Removes the chat with every thread below it (the workers of its workflow runs are threads of it), their runs, and the files sent in them. Their agents must
 * have stopped: a live run would be left without its row, so one at work anywhere in the tree refuses the whole delete. Each chat is announced on its own
 * (`chat.deleted`, the deepest first), so a client drops them all. The workflow runs the chat started go with it (their rows are keyed to it). The files' folders
 * go once the transaction commits. Returns the ids of every run removed.
 *
 * A chat's worktree row goes with the last chat that points at it. A standalone worktree keeps its row and setup state, unless it is `removedWorkspaceId`, the one that was
 * just removed from the disk.
 * The worktree on the disk and its branch are not touched here
 * (a delete that removes them does it first: `removeChatWorkspace`), and a worktree that stays is listed by git as any other.
 */
export function deleteChat(
    store: Store,
    chatId: string,
    attachments: AttachmentsService,
    removedWorkspaceId?: string
): string[] {
    return store.tx(() => {
        const chats = stoppedSubtree(store, requireChat(store, chatId));
        store.assertIdleSessionsStopped({ chatIds: new Set(chats.map(chat => chat.id)) });
        for (const each of chats) assertChatAvailable(store, each.id);
        const workspaceIds = new Set(chats.flatMap(each => (each.workspace ? [each.workspace.id] : [])));
        // The images of a thread are listed on the top-level chat, which stays.
        const listing = chatsListingImagesOf(
            store.db,
            chats.flatMap(each => runsOfChat(store.db, each.id).map(run => run.id))
        ).filter(({ chatId: id }) => !chats.some(each => each.id === id));
        const runIds = chats.reverse().flatMap(each => {
            const owner = getChatOwner(store.db, each.id);
            const runIdsOfChat = runsOfChat(store.db, each.id).map(run => run.id);

            attachments.removeOfChat(each.id);
            deleteChatAndRuns(store.db, each.id);
            store.emit(
                each.projectId,
                { type: 'chat.deleted', chatId: each.id, runIds: runIdsOfChat },
                undefined,
                owner
            );

            return runIdsOfChat;
        });

        for (const { projectId, chatId: id } of listing)
            store.emit(projectId, { type: 'chat.outputs.changed', chatId: id });

        for (const workspaceId of workspaceIds) {
            const workspace = getWorkspace(store.db, workspaceId);

            const kept = workspace && isStandaloneWorktree(workspace) && workspaceId !== removedWorkspaceId;

            if (workspace && !kept && chatsOfWorkspace(store.db, workspaceId).length === 0) {
                deleteWorkspace(store.db, workspaceId);
            }
        }

        return runIds;
    });
}

/** Archive a preflighted set of chats exactly once, keeping existing archival timestamps. */
export function archiveStoppedChats(store: Store, chats: readonly Chat[]): void {
    for (const chat of chats) assertChatAvailable(store, chat.id);
    const now = Date.now();
    for (const chat of [...chats].reverse()) {
        if (chat.archivedAt === undefined) saveChat(store, { ...chat, archivedAt: now });
    }
}

/**
 * Archives the chat with every thread below it, or brings the chat back. Only the flag changes: the runs, tasks and stream stay, and each chat keeps its
 * place in the order of activity. A chat whose agents are working cannot be archived, as it cannot be deleted: it would drop out of sight while still
 * busy, and so would a thread at work below it, which refuses the whole archive. Bringing a chat back brings only that chat: its threads stay archived.
 * Setting what is set already changes nothing.
 */
export function setChatArchived(store: Store, chatId: string, archived: boolean): Chat {
    return store.tx(() => {
        const chat = requireChat(store, chatId);

        assertChatAvailable(store, chat.id);

        if ((chat.archivedAt !== undefined) === archived) {
            return chat;
        }

        const { archivedAt: _, ...rest } = chat;

        if (!archived) {
            return saveChat(store, rest);
        }

        archiveStoppedChats(store, stoppedSubtree(store, chat));

        return requireChat(store, chat.id);
    });
}

/** Move a stopped thread and its descendants into a separate tree, or move a side chat into the main list, retaining its workspace and history. */
export function promoteChat(store: Store, chatId: string): Chat {
    return store.tx(() => {
        const chat = requireChat(store, chatId);
        if (!chat.parentChatId && !chat.sideChat) return chat;
        if (chat.parentChatId) {
            if (chat.queue?.some(item => item.command === 'compact'))
                throw conflict('Remove the queued compact request before moving this chat');
            for (const each of stoppedSubtree(store, chat)) {
                assertChatAvailable(store, each.id);
                assertNoPendingChatChange(store, each.id);
            }
            detachChat(store.db, chat.id);
        }
        if (chat.sideChat) {
            assertChatAvailable(store, chat.id);
            assertNoPendingChatChange(store, chat.id);
            clearSideChat(store.db, chat.id);
        }
        const promoted = requireChat(store, chat.id);
        store.emit(promoted.projectId, { type: 'chat.upserted', chat: promoted });
        return promoted;
    });
}

export function renameChat(store: Store, chatId: string, title: string): Chat {
    return store.tx(() => {
        const chat = requireChat(store, chatId);
        const trimmed = title.trim();

        if (!trimmed) {
            throw invalid('The title cannot be empty');
        }

        return saveChat(store, { ...chat, title: trimmed, updatedAt: Date.now() });
    });
}

/**
 * Changes how the chat's orchestrator works (`autopilot` decides alone, `default` asks the person). It may change at any time, the orchestrator working or not:
 * the chat alone changes here, and the mode is read as a session opens (`RunService.modeOf`: its system prompt and whether it has `ask_user`), so it applies
 * from the next turn on. A session that is open keeps the one it started with.
 */
export function setChatMode(store: Store, chatId: string, mode: ChatMode): Chat {
    return store.tx(() => {
        const chat = requireChat(store, chatId);

        if (chat.mode === mode) {
            return chat;
        }

        const nextPolicy = chat.autopilotPolicy
            ? resolveAutopilotPolicy(chat.autopilotPolicy, mode, effectiveAutopilotProfiles(store.db, chat.projectId))
            : undefined;

        return saveChat(store, {
            ...chat,
            mode,
            ...(nextPolicy && { autopilotPolicy: nextPolicy }),
            updatedAt: Date.now(),
        });
    });
}

/**
 * Updates the chat's granular Autopilot policy and keeps legacy `mode` synchronized (`off -> default`, `safe|full -> autopilot`).
 * Like `setChatMode`, the session reads the policy on the next turn.
 */
export function setChatAutopilot(store: Store, chatId: string, policy: AutopilotPolicy): Chat {
    return store.tx(() => {
        const chat = requireChat(store, chatId);
        const normalizedInput = normalizeAutopilotPolicy(policy) ?? policy;
        const mode = chatModeForAutopilotLevel(normalizedInput.level);
        const previousActive =
            chat.autopilotPolicy?.level && chat.autopilotPolicy.level !== 'off'
                ? chat.autopilotPolicy.level
                : (chat.autopilotPolicy?.lastActiveLevel ?? 'safe');
        const lastActiveLevel =
            normalizedInput.level === 'off'
                ? (normalizedInput.lastActiveLevel ?? previousActive)
                : normalizedInput.level;
        const normalized = resolveAutopilotPolicy(
            { ...normalizedInput, lastActiveLevel },
            mode,
            effectiveAutopilotProfiles(store.db, chat.projectId)
        );

        if (chat.mode === mode && JSON.stringify(chat.autopilotPolicy) === JSON.stringify(normalized)) {
            return chat;
        }

        return saveChat(store, {
            ...chat,
            mode,
            autopilotPolicy: normalized,
            updatedAt: Date.now(),
        });
    });
}

/**
 * Changes what the chat runs on. Like archiving, it is not activity: the chat keeps its place in the order. `model` and `effort` may change at any time (`null` clears one); the agent only while no orchestrator exists.
 * A field the call leaves out is kept, unless it can no longer hold: a different agent has other models, and a different model has other
 * levels, so what the same call does not name again is dropped. The chat alone changes here: the caller carries the choice to the
 * orchestrator run, which is what the next turn reads.
 */
export function setChatModel(
    store: Store,
    chatId: string,
    change: { engine?: EngineId; model?: string | null; effort?: string | null; fast?: boolean }
): Chat {
    return store.tx(() => {
        const chat = requireChat(store, chatId);
        const { engine: currentEngine, model: currentModel, effort: currentEffort, fast: currentFast, ...rest } = chat;
        const next = applyAgentChoice(
            { engine: currentEngine, model: currentModel, effort: currentEffort, fast: currentFast },
            change
        );

        if (next.engine !== currentEngine && chat.orchestratorRunId) {
            throw conflict('The provider of a chat is fixed once its first message was sent');
        }

        if (
            next.engine === currentEngine &&
            next.model === currentModel &&
            next.effort === currentEffort &&
            next.fast === currentFast
        ) {
            return chat;
        }

        return saveChat(store, {
            ...rest,
            ...(next.engine && { engine: next.engine }),
            ...(next.model && { model: next.model }),
            ...(next.effort && { effort: next.effort }),
            ...(next.fast && { fast: true }),
        });
    });
}
