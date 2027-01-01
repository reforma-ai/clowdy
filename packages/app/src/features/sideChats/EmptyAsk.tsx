import { ContentColumn } from '@clowdy/components/ContentColumn';
import { useRef, useState } from 'react';

import { useProjectState, useProjectUi } from '../../stores';
import { NewChatDrafts } from '../../stores/NewChatDrafts';
import { resolveSelection, visibleChats } from '../agents/agentTree';
import { ChatGreeting } from '../chats/ChatGreeting';
import { Composer } from '../chats/Composer';
import { saveDraft } from '../chats/composerDrafts';
import { newChatDefaults, startingChoice } from '../chats/newChatDefaults';
import styles from './SideChatsView.module.css';
import { sideChatsOf } from './sideChatsStore';

const draftStores = new Map<string, NewChatDrafts>();

function draftsOf(projectId: string): NewChatDrafts {
    let drafts = draftStores.get(projectId);
    if (!drafts) {
        drafts = new NewChatDrafts(`ask-${projectId}`);
        draftStores.set(projectId, drafts);
    }
    return drafts;
}

export function EmptyAsk() {
    const project = useProjectState();
    const ui = useProjectUi();
    const [drafts] = useState(() => draftsOf(project.id));
    const side = sideChatsOf(ui.projectId);
    const selectionVersion = useRef<number | undefined>(undefined);
    const [source] = useState(() => {
        const chats = visibleChats([...project.chats.values()], ui.chatOrder);
        return resolveSelection(project.chats, chats, project.runs, ui.chatId, ui.runId, ui.draft, !!ui.checkout);
    });
    const [draft, setDraft] = useState(() => {
        const existing = drafts.drafts.find(item => !item.deleting);
        if (existing) return existing;
        const created = drafts.createOrOpen(
            source.chat?.folderId ?? null,
            source.chat?.workspace ? { mode: 'existing', path: source.chat.workspace.path } : null
        );
        drafts.updateHandoffChoice(
            created.id,
            source.chat?.engine ?? source.run?.engine,
            source.chat?.model ?? source.run?.model,
            source.chat?.effort ?? source.run?.effort
        );
        return drafts.get(created.id)!;
    });
    const current = drafts.get(draft.id) ?? draft;
    const key = `@new-chat:ask-${project.id}:${current.id}`;
    const { engine, model, effort, fast } = current;
    const sourceWorkspace = source.chat && project.chats.get(source.chat.id)?.workspace;
    const workspace =
        current.workspace?.mode === 'existing' && sourceWorkspace?.path === current.workspace.path
            ? sourceWorkspace
            : undefined;
    const journalFor = (id: string) => ({
        key: `@new-chat:ask-${project.id}:${id}`,
        get: () => drafts.get(id),
        set: (
            operation: import('@clowdy/protocol').Command | undefined,
            chat?: import('@clowdy/protocol').Chat,
            firstMessage?: import('../../stores/NewChatDrafts').NewChatDraft['firstMessage'],
            attachments?: readonly import('@clowdy/protocol').Attachment[],
            reply?: import('../../stream/MessageActions').ReplyMessage
        ) =>
            drafts.updateOperation(
                id,
                operation as import('../../stores/NewChatDrafts').NewChatDraft['operation'],
                chat,
                firstMessage,
                attachments,
                reply
            ),
        clearRefused: () => drafts.clearRefused(id),
        setReply: (reply?: import('../../stream/MessageActions').ReplyMessage) => drafts.updateReply(id, reply),
    });
    return (
        <div className={styles.empty}>
            <div className={styles.emptyCenter}>
                <div className={styles.emptyGreetingSlot}>
                    <ChatGreeting className={styles.emptyGreeting} />
                </div>
                <ContentColumn className={styles.emptyComposer}>
                    <Composer
                        chat={undefined}
                        run={undefined}
                        simplified
                        minLines={3}
                        onSendMessage={() => {
                            selectionVersion.current = side.beginDraftSend();
                        }}
                        start={{
                            projectId: project.id,
                            sideChat: true,
                            draftKey: key,
                            draftDoc: current.doc,
                            folderId: current.folderId ?? undefined,
                            workspace: current.workspace ?? undefined,
                            defaults: {
                                ...startingChoice(newChatDefaults),
                                ...(engine && { engine }),
                                ...(source.chat?.mode && { mode: source.chat.mode }),
                            },
                            ...(engine && model && { initialModel: { engine, model, effort, fast } }),
                            ...(workspace && !workspace.ready && { waiting: 'Wait until the worktree is ready' }),
                            onModelPick: choice =>
                                drafts.updateHandoffChoice(
                                    current.id,
                                    choice.engine,
                                    choice.model,
                                    choice.effort,
                                    choice.fast
                                ),
                            onDraftChange: doc => {
                                saveDraft(key, doc);
                                drafts.updateDoc(current.id, doc);
                            },
                            journal: journalFor(current.id),
                            onStarted: (chatId, startedKey) => {
                                const id = startedKey?.slice(`@new-chat:ask-${project.id}:`.length) ?? current.id;
                                if (!drafts.remove(id)) return false;
                                side.add(
                                    chatId,
                                    false,
                                    selectionVersion.current !== undefined &&
                                        side.isCurrentSelection(selectionVersion.current)
                                );
                                return true;
                            },
                            onOpenBoundChat: chatId => side.add(chatId, false),
                            onRekeyBoundDraft: boundKey => {
                                const id = boundKey.slice(`@new-chat:ask-${project.id}:`.length);
                                const next = id ? drafts.rekey(id) : undefined;
                                if (!next) return undefined;
                                setDraft(next);
                                return { key: `@new-chat:ask-${project.id}:${next.id}`, journal: journalFor(next.id) };
                            },
                        }}
                    />
                </ContentColumn>
            </div>
        </div>
    );
}
