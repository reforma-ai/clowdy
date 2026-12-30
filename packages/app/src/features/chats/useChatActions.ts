import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { when } from 'mobx';
import { useRef, useState } from 'react';

import { useProjectUi, useRootStore } from '../../stores';
import { foldFinishedWork } from '../../stream/turns';
import { isActiveThread, orchestratorOf } from '../agents/agentTree';
import { archiveChat } from './archiveChat';
import { chatProvider, chatWritability } from './chatProvider';
import { isRunActive } from './chatRun';
import { perform } from './commands';
import { deleteChat } from './deleteChat';
import { downloadChat } from './download';
import { forkChat } from './forkChat';
import { startHandoff } from './handoff';

import type { Chat, ChatId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { ProjectState } from '../../stores';

/** What can be done to a chat, wherever its menu is: the `⋯` and the right click of its row in the list, and the `⋯` after its title. */
export interface ChatActions {
    rename: (chat: Chat) => void;
    branch: (chat: Chat, handoff: boolean) => void;
    download: (chat: Chat) => void;
    canFork: (chat: Chat) => boolean;
    archive: (chat: Chat) => void;
    promote: (chat: Chat) => void;
    remove: (chat: Chat) => void;
    /** Why the chat can be neither archived nor deleted now; absent when it can. */
    busy: (chat: Chat) => string | undefined;
}

interface ChatActionsOptions {
    /** The project the chat is in, on the device that holds it. */
    stateOf: (chat: Chat) => ProjectState;
    /** The device that holds the chat, when the caller knows it. */
    transportOf?: (chat: Chat) => Transport | undefined;
    /** The chat is the page on show, which moves on when the chat is archived. */
    isOpen: (chat: Chat) => boolean;
    /** The title turns into a field where the menu is. */
    onRename: (chat: Chat) => void;
}

/** The actions of a chat's menu (`ChatMenu`), and the chats that are on their way to the archive. */
export function useChatActions({ stateOf, transportOf, isOpen, onRename }: ChatActionsOptions): {
    actions: ChatActions;
    archivingIds: ReadonlySet<ChatId>;
} {
    const root = useRootStore();
    const ui = useProjectUi();
    const archiving = useRef(new Set<ChatId>());
    const [archivingIds, setArchivingIds] = useState<ReadonlySet<ChatId>>(new Set());
    const branchBusy = useRef(false);
    const runOf = (chat: Chat) => orchestratorOf(chat, stateOf(chat).runs);

    const actions: ChatActions = {
        download: chat => void downloadChat(root.transportFor({ projectId: chat.projectId, chatId: chat.id }), chat),
        canFork: chat => {
            if (!chat.orchestratorRunId) return false;
            const chatTransport =
                transportOf?.(chat) ?? root.transportFor({ projectId: chat.projectId, chatId: chat.id });
            const { agents, status } = root.agentsFor({ transport: chatTransport });
            return chatWritability(chat, runOf(chat), agents, status).writable;
        },
        branch: (chat, handoff) =>
            void (async () => {
                if (branchBusy.current || !chat.orchestratorRunId) return;
                branchBusy.current = true;
                const version = ui.navigationVersion;
                const stillOpen = () => ui.navigationVersion === version;
                const ownerState = stateOf(chat);
                try {
                    const stream = root
                        .streamsFor({ projectId: chat.projectId, chatId: chat.id })
                        .of(chat.orchestratorRunId);
                    await stream.load();
                    if (stream.status === 'loading') await when(() => stream.status !== 'loading');
                    if (!stillOpen()) return;
                    if (stream.status !== 'ready') {
                        toast.error({ message: m.desktop_conversation_the_conversation_could_not_be_loaded() });
                        return;
                    }
                    const answer = foldFinishedWork(stream.items, isRunActive(runOf(chat))).findLast(
                        block => block.kind === 'item' && block.answer
                    );
                    if (!answer || answer.kind !== 'item') {
                        toast.error({ message: m.desktop_conversation_there_is_no_answer_to_fork_yet() });
                        return;
                    }
                    const run = runOf(chat);
                    const engine = chatProvider(chat, run);
                    if (!handoff && !answer.item.canFork && !engine) {
                        toast.error({ message: m.desktop_conversation_the_agent_for_this_answer_is_unknown() });
                        return;
                    }
                    if (!handoff && answer.item.canFork) {
                        await forkChat({
                            root,
                            project: ownerState,
                            ui,
                            chatId: chat.id,
                            itemId: answer.item.id,
                            stillOpen,
                        });
                    } else {
                        await startHandoff({
                            root,
                            ui,
                            chat,
                            run,
                            itemId: answer.item.id,
                            engine,
                            stillOpen,
                        });
                    }
                } finally {
                    branchBusy.current = false;
                }
            })(),
        // The popover hands focus back to its trigger as it closes: starting at once would have that blur end the rename.
        rename: chat => void setTimeout(() => onRename(chat), 150),
        promote: chat => void perform(root, { type: 'chat.promote', chatId: chat.id }),
        archive: chat => {
            if (archiving.current.has(chat.id)) return;
            archiving.current.add(chat.id);
            setArchivingIds(new Set(archiving.current));
            const ownerState = stateOf(chat);
            void (async () => {
                try {
                    const archived = await archiveChat(root, ui, chat, isOpen(chat), ownerState);
                    if (archived) {
                        // The command can finish before the event that removes the row. Do not hold it forever if the feed is interrupted.
                        await when(
                            () =>
                                !ownerState.chats.has(chat.id) ||
                                ownerState.chats.get(chat.id)?.archivedAt !== undefined,
                            {
                                timeout: 3000,
                            }
                        ).catch(() => {});
                    }
                } finally {
                    archiving.current.delete(chat.id);
                    setArchivingIds(new Set(archiving.current));
                }
            })();
        },
        remove: chat =>
            deleteChat(
                root,
                chat,
                runOf(chat) !== undefined,
                stateOf(chat).threadsBelow(chat.id).length,
                stateOf(chat)
            ),
        // The daemon refuses both while an agent of the chat works, or an agent of a thread that would go with it.
        busy: chat => {
            if (archivingIds.has(chat.id)) return m.desktop_conversation_archiving_chat();
            if (isRunActive(runOf(chat))) return m.desktop_conversation_stop_the_chat_first();

            return stateOf(chat)
                .threadsBelow(chat.id)
                .some(thread => isActiveThread(thread, stateOf(chat).runs))
                ? m.desktop_conversation_stop_its_threads_first()
                : undefined;
        },
    };

    return { actions, archivingIds };
}
