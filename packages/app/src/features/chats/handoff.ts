import { type ComposerDoc, docMentions, mentionNodes } from '@clowdy/components/RichInput';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { when } from 'mobx';

import { chatProvider } from './chatProvider';
import { messageOf, newChatDraftKey, saveDraft } from './composerDrafts';
import { isDraftSending } from './draftSending';

import type { Chat, ChatId, Run, StreamItem } from '@clowdy/protocol';
import type { ProjectUi, RootStore } from '../../stores';

/** Match the daemon's digest over the bounded message history, newest first. */
export async function historyCheckpoint(items: readonly StreamItem[]): Promise<string> {
    const text = [...items]
        .filter(item => ['user', 'assistant', 'question'].includes(item.body.kind))
        .sort((a, b) => b.seq - a.seq)
        .map(item => `${JSON.stringify([item.id, item.seq, item.at, item.body])}\n`)
        .join('');
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

function withReference(draft: ComposerDoc, chat: Chat, anchor: string, checkpoint: string): ComposerDoc {
    const alreadyAdded = draft.content?.some(
        block =>
            docMentions(block).some(
                mention =>
                    mention.kind === 'chat' &&
                    mention.id === `chat:${chat.id}` &&
                    (mention.data as { through?: string; checkpoint?: string } | undefined)?.through === anchor &&
                    (mention.data as { through?: string; checkpoint?: string } | undefined)?.checkpoint === checkpoint
            ) && messageOf({ type: 'doc', content: [block] }) === `Continue the work from \`${chat.id}\``
    );
    if (alreadyAdded) return draft;
    const next = structuredClone(draft);
    const blocks = next.content ?? [];
    if (blocks.at(-1)?.type === 'paragraph' && !blocks.at(-1)?.content?.length) blocks.pop();
    blocks.push({
        type: 'paragraph',
        content: [
            { type: 'text', text: 'Continue the work from ' },
            ...mentionNodes({
                id: `chat:${chat.id}`,
                label: chat.title,
                kind: 'chat',
                trigger: '@',
                data: { chatId: chat.id, title: chat.title, through: anchor, checkpoint },
            }),
        ],
    });
    next.content = blocks;
    return next;
}

export interface Handoff {
    root: RootStore;
    /** The project's window, which goes to the new-chat page. */
    ui: ProjectUi;
    chat: Chat;
    /** The chat's orchestrator, for the provider of a chat that does not record one itself. */
    run: Run | undefined;
    /** Whether the person is still on the chat. Loading the conversation takes a moment: one who went elsewhere meanwhile is not taken to the new-chat page. */
    stillOpen?: () => boolean;
    /** Inclusive answer boundary, or the current end of the stream when omitted. */
    itemId?: string;
    /** The agent the new-chat page starts on, on its default model. Without one the page starts where the project and the last pick say. */
    engine?: string;
}

/** The items of the conversation up to and including the item `itemId`; `undefined` when the stream has no such item (the chat was rewritten since the press). */
export function itemsUpTo(items: readonly StreamItem[], itemId: string): StreamItem[] | undefined {
    const cut = items.find(item => item.id === itemId);

    return cut && items.filter(item => item.seq <= cut.seq);
}

/** The chats being handed off, so that a second press (or a second notice for the same chat) does not do it twice. */
const handingOff = new Set<ChatId>();

/** Open an unsent draft referencing the selected, immutable history boundary. */
export async function startHandoff({
    root,
    ui,
    chat,
    run,
    stillOpen = () => true,
    itemId,
    engine: startOn,
}: Handoff): Promise<boolean> {
    if (!chat.orchestratorRunId) {
        toast.error({ message: m.desktop_there_is_nothing_to_hand_off_yet_the_chat_has_no_messages() });

        return false;
    }

    if (handingOff.has(chat.id)) return false;

    handingOff.add(chat.id);

    try {
        const stream = root.streamsFor({ projectId: chat.projectId, chatId: chat.id }).of(chat.orchestratorRunId);

        await stream.load();

        // Someone else was loading it: `load` leaves that to them, so wait for the answer.
        if (stream.status === 'loading') await when(() => stream.status !== 'loading');

        if (stream.olderBefore !== undefined) await stream.reload();

        if (!stillOpen()) return false;

        if (stream.status !== 'ready') {
            toast.error({
                message: m.desktop_the_conversation_could_not_be_loaded_detail({
                    detail: stream.error ? `: ${stream.error}` : '',
                }),
            });

            return false;
        }

        const items = itemId === undefined ? stream.items : itemsUpTo(stream.items, itemId);

        if (!items) {
            toast.error({ message: m.desktop_that_answer_is_no_longer_in_the_conversation() });

            return false;
        }

        const anchor = itemId ? items.find(item => item.id === itemId) : items.at(-1);
        if (!anchor || !items.some(item => ['user', 'assistant', 'question'].includes(item.body.kind))) {
            toast.error({ message: m.desktop_there_is_nothing_to_hand_off_yet_the_chat_has_no_messages() });
            return false;
        }

        const checkpoint = await historyCheckpoint(items);
        if (!stillOpen()) return false;
        const engine = chatProvider(chat, run);
        const rawDaemonId =
            typeof root.resolveDaemonId === 'function'
                ? root.resolveDaemonId({ projectId: chat.projectId, chatId: chat.id })
                : undefined;
        const daemonId = rawDaemonId;
        const folderId = chat.folderId ?? null;
        const workspace = chat.workspace?.ready ? { mode: 'existing' as const, path: chat.workspace.path } : null;
        const matches = [...ui.newChatDrafts.findPlaces(folderId, workspace, daemonId)];
        if (!matches.length) matches.push(...ui.newChatDrafts.findPlaces(folderId, workspace));
        if (matches.length > 1) {
            toast.error({
                message: m.desktop_multiple_drafts_use_this_location_finish_or_move_one_before_handing_off(),
            });
            return false;
        }
        const existing = matches[0];
        if (existing && !existing.daemonId && daemonId)
            ui.newChatDrafts.updatePlace(existing.id, folderId, workspace, daemonId);
        const existingKey = existing ? `${newChatDraftKey(ui.projectId)}:${existing.id}` : undefined;
        if (
            existing &&
            (existing.operation ||
                existing.createdChat ||
                existing.firstMessage ||
                (existingKey && isDraftSending(existingKey)))
        ) {
            toast.error({ message: m.desktop_finish_sending_the_existing_draft_before_handing_off() });
            return false;
        }
        const draft = existing ?? ui.newChatDrafts.createOrOpen(folderId, workspace, daemonId);
        const destination = startOn ?? engine;
        const sameAgent = destination === engine;
        ui.newChatDrafts.updateHandoffChoice(
            draft.id,
            destination,
            sameAgent ? (chat.model ?? run?.model) : undefined,
            sameAgent ? (chat.effort ?? run?.effort) : undefined
        );
        const draftKey = `${newChatDraftKey(ui.projectId)}:${draft.id}`;
        const doc = withReference(draft.doc, chat, anchor.id, checkpoint);
        saveDraft(draftKey, doc);
        ui.newChatDrafts.updateDoc(draft.id, doc);
        // A chat in a worktree hands over to a chat in the same worktree, which is made and the folder the chat is pinned to. One whose worktree is not made yet has none to share.
        ui.openDraft([], folderId, workspace, destination ?? null, daemonId ?? null);

        return true;
    } finally {
        handingOff.delete(chat.id);
    }
}
