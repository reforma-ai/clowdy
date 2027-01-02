import { resolveAutopilotPolicy, STOPPED_TOOL, STOPPED_TOOL_MESSAGE } from '@clowdy/protocol';

import { getChatOwner } from '../actor';
import { toAttachment } from '../attachments/service';
import { getDelegationSnapshot, setDelegationSnapshot } from '../db/appSettings';
import { upsertChat } from '../db/chats';
import { itemRef, latestForkItemId, listItemsWithRefs } from '../db/items';
import { effectiveAutopilotProfiles } from '../db/projects';
import { countRunsWithRole, getRunWork, setRunWork, toldPolicyAfterCut, upsertRun } from '../db/runs';
import { copyImageOutputs } from '../domain/chatOutputs';
import { choiceOf, DEFAULT_CHAT_TITLE, requireChat, rootChatOf } from '../domain/chats';
import { copyItems, streamItem } from '../domain/items';
import { assertChatAvailable, beginChatChange } from '../domain/workspaces';
import { conflict, EngineFailure, invalid, notFound, unavailable } from '../errors';
import { newId } from '../ids';
import { requireEnabled } from './messages';

import type { Attachment, Chat, Run, StreamItem, StreamItemBody } from '@clowdy/protocol';
import type { Services } from '../commands/context';
import type { DelegationSnapshot } from '../db/appSettings';

type ForkDeps = Pick<Services, 'store' | 'runs' | 'agents' | 'driver' | 'attachments'>;

interface ForkThread {
    title: string;
    role: NonNullable<Chat['delegationRole']>;
    snapshot: DelegationSnapshot | undefined;
    automationRunId?: string;
}

/** `(1) foo` for `foo`, `(2) foo` for `(1) foo`: the number counts the forks the title has been through. A chat with no title of its own keeps none. */
export function forkTitle(title: string): string {
    const text = title.trim();

    if (!text || text === DEFAULT_CHAT_TITLE) {
        return DEFAULT_CHAT_TITLE;
    }

    const numbered = /^\((\d{1,6})\) (\S.*)$/s.exec(text);

    return numbered ? `(${Number(numbered[1]) + 1}) ${numbered[2]}` : `(1) ${text}`;
}

/** What a fork is made of, once the refusals are behind it. */
interface ForkPlan {
    chat: Chat;
    run: Run;
    answer: StreamItem;
    ref: string;
}

/**
 * Everything that can be refused without asking the agent: the chat has a conversation, the item is a final answer the app may fork (`canFork`: it holds a
 * rewind point, its run is a chat's orchestrator, and the agent can fork), and the agent is switched on.
 */
function planFork({ store, runs, agents }: ForkDeps, chatId: string, itemId?: string): ForkPlan {
    const chat = requireChat(store, chatId);
    assertChatAvailable(store, chatId);

    if (!chat.orchestratorRunId) {
        throw invalid('This chat has no conversation to fork yet');
    }

    const run = runs.require(chat.orchestratorRunId);
    const point = itemId ?? latestForkItemId(store.db, run.id);

    if (!point) throw invalid('This chat has no forkable answer yet');
    const answer = streamItem(store, run, point);
    if (!answer) throw notFound('Message', point);

    const ref = answer.canFork ? itemRef(store.db, run.id, answer.seq) : undefined;

    if (!answer.canFork || !ref) {
        throw invalid('This message cannot be forked');
    }

    if (!run.sessionId) {
        throw invalid('This chat has no conversation to fork yet');
    }

    requireEnabled(agents, run.engine);

    return { chat, run, answer, ref };
}

/** The agent's reason, as one phrase of the daemon's own: no trailing period, since the person reads it in a toast. */
export const reasonOf = (error: EngineFailure) => error.message.trim().replace(/\.+$/, '');

/**
 * A new chat from a final answer of another, with the conversation through that answer. The agent forks its session first (a short job of its
 * own that takes no slot and does not touch the source session, so the source chat may be working), then, in one transaction, the chat, its at-rest
 * orchestrator run holding the copy's session, and the history are made. When the agent cannot fork nothing is created. Returns the part that changes
 * Clowdy, to run in the transaction that also stores the command's result (see `executeCommandAsync`).
 *
 * Both kinds of fork keep the project's working folder, agent, model and level, and record their origin in `Chat.forkedFrom`. A root fork keeps the
 * source's mode and uses `forkTitle(source)`; a thread uses its own title, role and brief. Its run is `succeeded` like any run whose turn ended, with the copy's session id and the
 * answer as its result, so the next message resumes the copy through the normal path (`sendMessage`: no first-message prefix, the history already has it).
 *
 * The stream is a copy of the source's items through the answer: new ids, the same `seq`, time and rewind points (the copied session holds the same
 * provider messages, so Fork and Edit work on what was inherited). Native sub-agents' runs are not copied, so a sub-agent card in the copy has no child to
 * open (the card says only that the agent ran); a call still running in the source is shown stopped, since the fork has no process of its own. The files of
 * copied messages are copied too, as files of the new chat (`AttachmentsService.copyInto`). Nothing but the new chat and its run is announced: the copied
 * items are read when the chat is opened.
 */
export async function prepareFork(services: ForkDeps, chatId: string, itemId?: string, signal?: AbortSignal) {
    const { store, driver, attachments } = services;
    const plan = planFork(services, chatId, itemId);
    const release = beginChatChange(store, chatId);
    let sessionId: string;

    try {
        sessionId = await driver.forkSession(plan.run.id, plan.ref, signal);
    } catch (error) {
        release();
        if (error instanceof EngineFailure) {
            throw unavailable(`Couldn't fork the conversation: ${reasonOf(error)}`);
        }

        throw error;
    }

    const apply = (thread?: ForkThread): { chat: Chat } => {
        release();
        // The source may have been deleted, or its stream cut, while the agent copied the session: the copy is then left in the agent's own list, unused.
        const source = requireChat(store, plan.chat.id);
        assertChatAvailable(store, source.id);
        const answer =
            source.orchestratorRunId === plan.run.id ? streamItem(store, plan.run, plan.answer.id) : undefined;

        if (!answer) {
            throw conflict('The chat changed while it was forked. Try again.');
        }

        const stored = listItemsWithRefs(store.db, plan.run.id, answer.seq);
        const now = Date.now();
        const chatId = newId('cht');
        const runId = newId('run');
        const title = thread?.title ?? forkTitle(source.title);
        const run: Run = {
            id: runId,
            projectId: source.projectId,
            rootRunId: runId,
            chatId,
            role: 'orchestrator',
            name: `Orchestrator ${String(countRunsWithRole(store.db, source.projectId, 'orchestrator') + 1).padStart(2, '0')}`,
            summary: title,
            status: 'succeeded',
            engine: plan.run.engine,
            ...(plan.run.model && { model: plan.run.model }),
            ...(plan.run.effort && { effort: plan.run.effort }),
            ...(plan.run.fast && { fast: true }),
            sessionId,
            ...(answer.body.kind === 'assistant' && { result: answer.body.text }),
            createdAt: now,
            startedAt: now,
            finishedAt: now,
        };
        const chat: Chat = {
            id: chatId,
            projectId: source.projectId,
            title,
            mode: thread ? 'autopilot' : source.mode,
            ...(!thread &&
                source.autopilotPolicy && {
                    autopilotPolicy: resolveAutopilotPolicy(
                        source.autopilotPolicy,
                        source.mode,
                        effectiveAutopilotProfiles(store.db, source.projectId)
                    ),
                }),
            ...choiceOf(run),
            orchestratorRunId: runId,
            ...(thread && { parentChatId: source.id, delegationRole: thread.role }),
            ...(thread?.automationRunId && { automationRunId: thread.automationRunId }),
            // The copy's session lives in the folder the source works in, and a later turn resumes it there.
            ...(source.folderId && { folderId: source.folderId }),
            // Its session was opened in the source's worktree: the same row, so the chats that share the worktree are all known.
            ...(source.workspace && { workspace: source.workspace }),
            forkedFrom: { chatId: source.id, atSeq: answer.seq },
            createdAt: now,
            updatedAt: now,
        };

        // The chat's row comes first, since the run and the files point at it; it is announced last, when everything it names is there.
        upsertChat(store.db, chat, getChatOwner(store.db, source.id));
        const snapshot = thread ? thread.snapshot : getDelegationSnapshot(store.db, source.id);
        if (snapshot) setDelegationSnapshot(store.db, chatId, snapshot);
        upsertRun(store.db, run);
        const { cwd, toldPolicy } = getRunWork(store.db, plan.run.id);
        setRunWork(store.db, runId, { cwd, toldPolicy: toldPolicyAfterCut(toldPolicy) });
        store.emit(run.projectId, { type: 'run.upserted', run });

        const annotationIds = stored.flatMap(({ item }) =>
            item.body.kind === 'user' ? (item.body.annotations ?? []).map(annotation => annotation.screenshotId) : []
        );
        const annotationFiles = attachments.sentIn(source.id, annotationIds).map(toAttachment);
        if (annotationFiles.length !== new Set(annotationIds).size)
            throw unavailable('A browser comment image is unavailable');
        const questionAttachments = stored.flatMap(({ item }) => {
            if (item.body.kind !== 'question') return [];
            const fromAnswers = Object.values(item.body.answers ?? {}).flatMap(entry => [
                ...(entry.attachments ?? []),
                ...(entry.note?.attachments ?? []),
            ]);
            const seen = new Set<string>();
            return [...(item.body.attachments ?? []), ...fromAnswers, ...(item.body.note?.attachments ?? [])].filter(
                file => {
                    if (seen.has(file.id)) return false;
                    seen.add(file.id);
                    return true;
                }
            );
        });
        const files = attachments.copyInto(
            [
                ...stored.flatMap(({ item }) => (item.body.kind === 'user' ? (item.body.attachments ?? []) : [])),
                ...questionAttachments,
                ...annotationFiles,
            ],
            { projectId: source.projectId, chatId, runId }
        );
        store.afterRollback(files.undo);

        try {
            if (annotationIds.some(id => !files.copies.has(id)))
                throw unavailable('A browser comment image could not be copied');
            const items = copyItems(store, stored, runId, body => inherited(body, files.copies, chatId));
            // A thread's fork is listed on the top-level chat, which has these images already.
            if (!thread) copyImageOutputs(store, rootChatOf(store, source).id, { chat, runId }, items);
            store.emit(chat.projectId, { type: 'chat.upserted', chat });

            return { chat };
        } catch (error) {
            files.undo();
            throw error;
        }
    };

    return { apply, release };
}

/** What a copied item says in the fork: its files are the fork's own copies, and a call that was still running has no process here to finish it. */
function inherited(body: StreamItemBody, copies: ReadonlyMap<string, Attachment>, chatId: string): StreamItemBody {
    if (body.kind === 'user' && body.annotations?.length) {
        return {
            ...body,
            attachments: body.attachments?.map(file => copies.get(file.id) ?? file),
            annotations: body.annotations.map(annotation => ({
                ...annotation,
                owner: { ...annotation.owner, draftId: chatId },
                screenshotId: copies.get(annotation.screenshotId)!.id,
            })),
        };
    }
    if (body.kind === 'question') {
        const mappedAnswers = body.answers
            ? Object.fromEntries(
                  Object.entries(body.answers).map(([id, entry]) => [
                      id,
                      {
                          ...entry,
                          ...(entry.attachments?.length && {
                              attachments: entry.attachments.map(file => copies.get(file.id) ?? file),
                          }),
                          ...(entry.note?.attachments?.length && {
                              note: {
                                  ...entry.note,
                                  attachments: entry.note.attachments.map(file => copies.get(file.id) ?? file),
                              },
                          }),
                      },
                  ])
              )
            : undefined;
        if (body.attachments?.length || mappedAnswers || body.note?.attachments?.length) {
            return {
                ...body,
                ...(body.attachments?.length && {
                    attachments: body.attachments.map(file => copies.get(file.id) ?? file),
                }),
                ...(mappedAnswers && { answers: mappedAnswers }),
                ...(body.note?.attachments?.length && {
                    note: { ...body.note, attachments: body.note.attachments.map(file => copies.get(file.id) ?? file) },
                }),
            };
        }
    }
    if (body.kind === 'user' && body.attachments?.length) {
        return { ...body, attachments: body.attachments.map(file => copies.get(file.id) ?? file) };
    }

    if (body.kind === 'tool' && body.state === 'running') {
        return { ...body, state: 'error', error: STOPPED_TOOL, errorMessage: STOPPED_TOOL_MESSAGE };
    }

    return body;
}
