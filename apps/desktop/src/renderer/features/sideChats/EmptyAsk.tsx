import { Button } from '@clowdy/components/Button';
import { ContentColumn } from '@clowdy/components/ContentColumn';
import { Text } from '@clowdy/components/Text';
import * as localizedMessages from '@clowdy/i18n/messages';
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
        return resolveSelection(project.chats, chats, project.runs, ui.chatId, ui.runId, ui.draft);
    });
    const [draft] = useState(() => {
        if (drafts.drafts[0]) return drafts.drafts[0];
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
    const key = `@new-chat:ask-${project.id}:${draft.id}`;
    const { engine, model, effort, fast } = current;
    const sourceWorkspace = source.chat && project.chats.get(source.chat.id)?.workspace;
    const workspace =
        draft.workspace?.mode === 'existing' && sourceWorkspace?.path === draft.workspace.path
            ? sourceWorkspace
            : undefined;
    return (
        <div className={styles.empty}>
            <ChatGreeting />
            <ContentColumn className={styles.emptyComposer}>
                {current.boundChatId && (
                    <div role="status">
                        <Text color="secondary">
                            {current.boundChatMissing
                                ? 'The chat for this draft was deleted. Copy unsent text and recreate comments in a new chat'
                                : 'This draft was started in another window. Copy unsent text and recreate comments in that chat'}
                        </Text>
                        {!current.boundChatMissing && (
                            <Button variant="inline" onPress={() => side.add(current.boundChatId!, true, true)}>
                                {localizedMessages.desktop_open_chat()}
                            </Button>
                        )}
                    </div>
                )}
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
                        folderId: draft.folderId ?? undefined,
                        workspace: draft.workspace ?? undefined,
                        defaults: {
                            ...startingChoice(newChatDefaults),
                            ...(engine && { engine }),
                            ...(source.chat?.mode && { mode: source.chat.mode }),
                        },
                        ...(engine && model && { initialModel: { engine, model, effort, fast } }),
                        ...(workspace && !workspace.ready && { waiting: 'Wait until the worktree is ready' }),
                        onModelPick: choice =>
                            drafts.updateHandoffChoice(
                                draft.id,
                                choice.engine,
                                choice.model,
                                choice.effort,
                                choice.fast
                            ),
                        onDraftChange: doc => {
                            saveDraft(key, doc);
                            drafts.updateDoc(draft.id, doc);
                        },
                        journal: {
                            key,
                            get: () => drafts.get(draft.id),
                            set: (operation, chat, firstMessage, attachments, reply) =>
                                drafts.updateOperation(draft.id, operation, chat, firstMessage, attachments, reply),
                            clearRefused: () => drafts.clearRefused(draft.id),
                            setReply: reply => drafts.updateReply(draft.id, reply),
                        },
                        onStarted: chatId => {
                            if (!drafts.remove(draft.id)) return false;
                            side.add(
                                chatId,
                                false,
                                selectionVersion.current !== undefined &&
                                    side.isCurrentSelection(selectionVersion.current)
                            );
                            return true;
                        },
                    }}
                />
            </ContentColumn>
        </div>
    );
}
