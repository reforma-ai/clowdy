import * as m from '@clowdy/i18n/messages';

import { chatOfRun } from '../agents/agentTree';
import { isClaimRun } from '../backends/taskMapping';
import { startedChatProvider } from '../chats/chatProvider';
import { providerName, type RunNamer } from './taskView';

import type {
    Actor,
    BackendActor,
    Chat,
    ChatId,
    Run,
    RunId,
    Task,
    TaskComment,
    TaskEvent,
    TaskId,
} from '@clowdy/protocol';
import type { TaskChatActivityOptions } from '../backends/taskChatActivity';
import type { BackendTaskSource } from '../backends/taskSource';

export interface TimelineAuthor {
    /** Display name for the author: You, member name, chat title, provider name, Agent on <machine>, or Agent. */
    name: string;
    /** Distinguishes human member avatars from agent/provider marks. */
    kind: 'user' | 'agent';
    /** Engine/provider id rendered via `AgentMark` when `kind === 'agent'`; `undefined` renders the generic message icon. */
    engine?: string;
    /** Click handler to open the author's chat (or run fallback) when available. */
    onOpen?: () => void;
    /** Full title shown on hover when truncated. */
    title?: string;
}

export type RunTimelinePhase = 'waiting' | 'started' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';

export type TimelineEntry =
    | {
          type: 'event';
          id: string;
          at: number;
          event: TaskEvent;
          /** True when synthesized from `task.createdBy`/`task.createdAt` for legacy tasks without durable `created` events. */
          synthetic?: boolean;
      }
    | {
          type: 'run';
          id: string;
          at: number;
          run: Run;
          phase: RunTimelinePhase;
          detail?: string;
      }
    | {
          type: 'comment';
          id: string;
          at: number;
          comment: TaskComment;
      };

export interface BuildTaskTimelineInput {
    task?: Task;
    events: readonly TaskEvent[];
    taskRuns: readonly Run[];
    comments: readonly TaskComment[];
}

function entryRank(entry: TimelineEntry): number {
    if (entry.type === 'event') return entry.event.kind === 'created' ? 0 : 1;
    if (entry.type === 'run') return 2;
    return 3;
}

/**
 * Merges durable task events, local run lifecycle events, and comments into one GitHub-style oldest-first timeline.
 * Synthesizes a fallback `created` event from `task.createdBy`/`task.createdAt` when no durable `created` event exists.
 */
export function buildTaskTimeline({ task, events, taskRuns, comments }: BuildTaskTimelineInput): TimelineEntry[] {
    const entries: TimelineEntry[] = [];
    let hasCreated = false;

    for (const event of events) {
        if (event.kind === 'created') hasCreated = true;
        entries.push({ type: 'event', id: event.id, at: event.createdAt, event });
    }

    if (task && !hasCreated) {
        const id = `synthetic:created:${task.id}`;
        entries.push({
            type: 'event',
            id,
            at: task.createdAt,
            synthetic: true,
            event: {
                id,
                taskId: task.id,
                actor: task.createdBy,
                kind: 'created',
                createdAt: task.createdAt,
            },
        });
    }

    for (const run of taskRuns) {
        if (isClaimRun(run)) continue;

        if (run.startedAt === undefined) {
            entries.push({
                type: 'run',
                id: `run:${run.id}:queued`,
                at: run.createdAt,
                run,
                phase: 'waiting',
            });
        } else {
            entries.push({
                type: 'run',
                id: `run:${run.id}:started`,
                at: run.startedAt,
                run,
                phase: 'started',
            });
        }

        if (
            run.finishedAt !== undefined &&
            (run.status === 'succeeded' ||
                run.status === 'failed' ||
                run.status === 'cancelled' ||
                run.status === 'interrupted')
        ) {
            entries.push({
                type: 'run',
                id: `run:${run.id}:finished`,
                at: run.finishedAt,
                run,
                phase: run.status,
                detail: run.error ?? run.result,
            });
        }
    }

    for (const comment of comments) {
        entries.push({ type: 'comment', id: comment.id, at: comment.createdAt, comment });
    }

    return entries.sort((a, b) => a.at - b.at || entryRank(a) - entryRank(b));
}

/** Concise action phrase displayed after the author on a durable timeline event row. */
export function eventActionText(event: TaskEvent): string {
    switch (event.kind) {
        case 'created':
            return event.actor.kind === 'provider' && event.actor.provider !== 'agent'
                ? m.desktop_task_event_imported()
                : m.desktop_task_event_created();
        case 'archived':
            return m.desktop_task_event_archived();
        case 'restored':
            return m.desktop_task_event_restored();
        case 'edited':
            return editedActionText(event);
    }
}

function editedActionText(event: TaskEvent): string {
    const from = event.from?.trim() || undefined;
    const to = event.to?.trim() || undefined;

    switch (event.field) {
        case 'status':
            if (from && to) return m.desktop_task_event_moved_from_to({ from, to });
            if (to) return m.desktop_task_event_moved_to({ to });
            return m.desktop_task_event_edited_status();
        case 'title':
            return to ? m.desktop_task_event_edited_title_to({ to }) : m.desktop_task_event_edited_title();
        case 'description':
            return m.desktop_task_event_edited_description();
        case 'priority':
            if (from && to) return m.desktop_task_event_changed_priority({ from, to });
            if (to) return m.desktop_task_event_set_priority({ to });
            if (from) return m.desktop_task_event_cleared_priority();
            return m.desktop_task_event_edited_priority();
        case 'estimate':
            if (from && to) return m.desktop_task_event_changed_estimate({ from, to });
            if (to) return m.desktop_task_event_set_estimate({ to });
            if (from) return m.desktop_task_event_cleared_estimate();
            return m.desktop_task_event_edited_estimate();
        case 'assignee':
            if (from && to) return m.desktop_task_event_changed_assignee({ from, to });
            if (to) return m.desktop_task_event_assigned_to({ to });
            if (from) return m.desktop_task_event_unassigned();
            return m.desktop_task_event_edited_assignee();
        case 'parent':
            if (from && to) return m.desktop_task_event_changed_parent({ from, to });
            if (to) return m.desktop_task_event_set_parent({ to });
            if (from) return m.desktop_task_event_removed_parent();
            return m.desktop_task_event_edited_parent();
        case 'labels':
            return m.desktop_task_event_edited_labels();
        case 'dependencies':
            return m.desktop_task_event_edited_dependencies();
        case 'references':
            return m.desktop_task_event_edited_references();
        default:
            return m.desktop_task_event_updated();
    }
}

const RUN_PHASE_TEXT: Record<RunTimelinePhase, () => string> = {
    waiting: m.desktop_task_event_run_waiting,
    started: m.desktop_task_event_run_started,
    succeeded: m.desktop_task_event_run_finished,
    failed: m.desktop_task_event_run_failed,
    cancelled: m.desktop_task_event_run_cancelled,
    interrupted: m.desktop_task_event_run_interrupted,
};

/** Concise action phrase displayed after the author on a local run lifecycle row. */
export function runActionText(phase: RunTimelinePhase): string {
    return RUN_PHASE_TEXT[phase]();
}

export interface TimelineAuthorContext {
    chats: ReadonlyMap<ChatId, Chat>;
    runs: ReadonlyMap<RunId, Run>;
    labelOf: RunNamer;
    source?: BackendTaskSource;
    taskCreator?: BackendActor;
    onOpenChat?: (chatId: ChatId) => void;
    onOpenRun?: (runId: RunId) => void;
    localChatOf?: TaskChatActivityOptions['localChatOf'];
    remoteChatOf?: TaskChatActivityOptions['remoteChatOf'];
    onOpenLocal?: (localChatId: string) => void;
    onOpenRemote?: (machineId: string, chatId: string) => void;
}

function resolveBackendActor(
    backendActor: BackendActor | undefined,
    fallbackActor: Actor,
    ctx: TimelineAuthorContext
): TimelineAuthor {
    const source = ctx.source!;

    if (!backendActor) {
        if (fallbackActor.kind === 'provider' && fallbackActor.provider !== 'agent') {
            return { kind: 'agent', name: providerName(fallbackActor.provider), engine: fallbackActor.provider };
        }
        return { kind: 'user', name: source.actorLabel(undefined) };
    }

    if (backendActor.kind === 'user') {
        return { kind: 'user', name: source.actorLabel(backendActor) };
    }

    const fallbackName = source.actorLabel(backendActor);

    if (backendActor.chatId) {
        const own = ctx.localChatOf?.(backendActor.machineId, backendActor.chatId);
        if (own) {
            const name = own.title.trim() || fallbackName;
            return {
                kind: 'agent',
                name,
                engine: own.engine,
                onOpen: ctx.onOpenLocal ? () => ctx.onOpenLocal!(backendActor.chatId!) : undefined,
                title: name,
            };
        }

        const remote = ctx.remoteChatOf?.(backendActor.machineId, backendActor.chatId);
        if (remote && (remote.title || remote.canOpen)) {
            const name = remote.title?.trim() || fallbackName;
            return {
                kind: 'agent',
                name,
                engine: remote.engine,
                onOpen:
                    remote.canOpen && ctx.onOpenRemote
                        ? () => ctx.onOpenRemote!(backendActor.machineId, backendActor.chatId!)
                        : undefined,
                title: name,
            };
        }
    }

    return { kind: 'agent', name: fallbackName, engine: undefined, title: fallbackName };
}

/** Resolves a local `Run` to its real chat title, `AgentMark` provider id, and click-to-open chat handler (falling back to `openRun`). */
export function resolveRunAuthor(run: Run, ctx: TimelineAuthorContext): TimelineAuthor {
    const chat = chatOfRun(ctx.chats.values(), run);

    if (chat) {
        const name = chat.title.trim() || ctx.labelOf(run);
        return {
            kind: 'agent',
            name,
            engine: startedChatProvider(chat, run) ?? run.engine,
            onOpen: ctx.onOpenChat
                ? () => ctx.onOpenChat!(chat.id)
                : ctx.onOpenRun
                  ? () => ctx.onOpenRun!(run.id)
                  : undefined,
            title: name,
        };
    }

    const name = ctx.labelOf(run);
    return {
        kind: 'agent',
        name,
        engine: run.engine,
        onOpen: ctx.onOpenRun ? () => ctx.onOpenRun!(run.id) : undefined,
        title: name,
    };
}

function resolveLocalActor(actor: Actor, ctx: TimelineAuthorContext): TimelineAuthor {
    if (actor.kind === 'user') return { kind: 'user', name: m.desktop_conversation_you() };

    if (actor.kind === 'provider') {
        const name = providerName(actor.provider);
        return { kind: 'agent', name, engine: actor.provider, title: name };
    }

    const run = ctx.runs.get(actor.runId);
    if (!run) return { kind: 'agent', name: 'Agent', engine: undefined };

    return resolveRunAuthor(run, ctx);
}

/** Resolves the uniform author identity for a task comment (local or backend Space). */
export function resolveCommentAuthor(comment: TaskComment, ctx: TimelineAuthorContext): TimelineAuthor {
    if (ctx.source) {
        return resolveBackendActor(ctx.source.commentActor(comment.id), comment.author, ctx);
    }

    return resolveLocalActor(comment.author, ctx);
}

/** Resolves the uniform author identity for a durable (or synthetic) task event (local or backend Space). */
export function resolveEventAuthor(
    event: TaskEvent,
    synthetic: boolean | undefined,
    ctx: TimelineAuthorContext
): TimelineAuthor {
    if (ctx.source) {
        const backendActor = synthetic ? ctx.taskCreator : ctx.source.eventActor(event.id);
        return resolveBackendActor(backendActor, event.actor, ctx);
    }

    return resolveLocalActor(event.actor, ctx);
}

export function timelineEntryCount(entries: readonly TimelineEntry[], commentTotal: number, isCut: boolean): number {
    if (!isCut) return entries.length;
    const nonComments = entries.filter(entry => entry.type !== 'comment').length;
    return commentTotal + nonComments;
}

export type { TaskId };
