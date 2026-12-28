import { Breadcrumb } from '@clowdy/components/Breadcrumb';
import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { ContentColumn } from '@clowdy/components/ContentColumn';
import { Input } from '@clowdy/components/Input';
import { Popover, PopoverTrigger } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { ArrowUp, More } from '@clowdy/icons/14';
import { useEffect, useRef, useState } from 'react';

import { useRunLabel } from '../../shared';
import { ChatUsageStatus } from '../../shell/UsageStatus';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { ChatCheckoutBadge } from '../agents/ChatCheckoutBadge';
import { openChat, openRun } from './archiveChat';
import { ChatMenu } from './ChatMenu';
import styles from './ConversationHeader.module.css';
import { perform } from './commands';
import { composerEngine } from './composerEngine';
import { conversationHeaderPath, foldedPath, type HeaderTarget } from './conversationHeaderPath';
import { useConversationPromptJump } from './conversationPromptJump';
import { useChatActions } from './useChatActions';

import type { Chat, ChatId, Run } from '@clowdy/protocol';

export interface ConversationHeaderProps {
    /** The chat the page belongs to. Absent only for a sub-agent whose chat is gone. */
    chat: Chat | undefined;
    /** The native sub-agent the page shows; absent on a chat's own page (a thread is one). */
    subagent?: Run;
    /** Whether the header offers jumping to the person's latest prompt. Defaults to the enclosing conversation's state. */
    canJumpToLastPrompt?: boolean;
    /** Scroll the conversation to the person's latest prompt. Defaults to the enclosing conversation's handler. */
    onJumpToLastPrompt?: () => void;
}

/**
 * The header over every conversation, made of the chats' own titles, in the column of the messages (not at the page's edge) and in the type of a heading of a card (`heading-5`), with no border. A chat shows its title; a thread the path down to it (`Chat › Thread`); a native sub-agent the path of
 * its chat and then its own name, with the sub-agents it runs inside between them. Every part but the last opens that page; the last is the page itself. A long path folds its
 * middle into `…`, which opens it out, and titles truncate. It has no status of the run: the stream, the box and the list's dots say it. A sub-agent's own part is what it was asked to do (`runLabel`), so there is no line for it under the path. Stop, the model and the mode are in the message box, not here.
 * After the title of a chat is the `⋯` with the menu its row in the list has: on a phone the list is out of sight and its rows have no hover. For the same reason a phone has the
 * pull request or the commits of the chat's checkout at the end of the line, and after them the limits of the provider it runs on, which a wide window has in its title band.
 */
export function ConversationHeader({
    chat,
    subagent,
    canJumpToLastPrompt,
    onJumpToLastPrompt,
}: ConversationHeaderProps) {
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const label = useRunLabel();
    const promptJump = useConversationPromptJump();
    // On a phone the line is the title's, and the marks beside the messages lead to any of them.
    const showJumpToLastPrompt = !root.ui.compact && (canJumpToLastPrompt ?? promptJump?.canJumpToLastPrompt ?? false);
    const jumpToLastPrompt = onJumpToLastPrompt ?? promptJump?.jumpToLastPrompt;
    const [isOpenedOut, setIsOpenedOut] = useState(false);
    const pathRef = useRef<HTMLDivElement>(null);
    const [renamingId, setRenamingId] = useState<ChatId | null>(null);
    // The chat the page is, which can be renamed and has the menu: not one in the archive, nor the chat of a sub-agent.
    const own = chat && !subagent && chat.archivedAt === undefined ? chat : undefined;

    const parts = conversationHeaderPath({
        chats: project.chats,
        runs: project.runs,
        chat,
        subagent,
        label,
    });
    const firstHidden = useRef(parts[1]?.label);

    firstHidden.current = parts[1]?.label;

    // The `…` that was pressed is gone: the keyboard goes to the first part it uncovered, not back to the top of the page. The part is found by its name, since the `…` may
    // still be in the page when this runs (the path removes a part after the render that drops it).
    useEffect(() => {
        if (!isOpenedOut) return;

        [...(pathRef.current?.querySelectorAll('button') ?? [])]
            .find(button => button.textContent === firstHidden.current)
            ?.focus();
    }, [isOpenedOut]);

    const open = (target: HeaderTarget) =>
        void (target.kind === 'chat'
            ? openChat(root, project, ui, target.chatId)
            : openRun(root, project, ui, target.runId));

    return (
        <header className={styles.root} data-conversation-header="">
            <ContentColumn className={styles.header}>
                <div className={styles.line}>
                    <div className={styles.title}>
                        <div ref={pathRef} className={styles.path}>
                            <Breadcrumb variant="heading-5" aria-label={m.desktop_conversation_conversation_path()}>
                                {foldedPath(parts, isOpenedOut).map((item, index, items) => {
                                    if ('fold' in item)
                                        return (
                                            <Breadcrumb.Link key="fold" onPress={() => setIsOpenedOut(true)}>
                                                <span aria-hidden>…</span>
                                                <span
                                                    className={styles.visuallyHidden}
                                                >{`Show ${item.hidden} more`}</span>
                                            </Breadcrumb.Link>
                                        );

                                    const { target } = item;

                                    return index === items.length - 1 ? (
                                        <Breadcrumb.Page key={item.key} className={styles.page}>
                                            {own ? (
                                                <ChatTitle
                                                    chat={own}
                                                    label={item.label}
                                                    isRenaming={renamingId === own.id}
                                                    onRenaming={next => setRenamingId(next ? own.id : null)}
                                                />
                                            ) : (
                                                <span title={item.label}>{item.label}</span>
                                            )}
                                        </Breadcrumb.Page>
                                    ) : (
                                        <Breadcrumb.Link
                                            key={item.key}
                                            isDisabled={target === undefined}
                                            onPress={target && (() => open(target))}
                                        >
                                            {/* A title that is cut short reads in full on hover; a chat in the archive says why it does not open. */}
                                            <span title={target ? item.label : `${item.label}, in the archive`}>
                                                {item.label}
                                            </span>
                                        </Breadcrumb.Link>
                                    );
                                })}
                            </Breadcrumb>
                        </div>
                        {own && renamingId !== own.id && (
                            <TitleMenu key={own.id} chat={own} onRename={() => setRenamingId(own.id)} />
                        )}
                    </div>
                    {!subagent && chat?.parentChatId && chat.delegationRole && (
                        <Chip
                            shape="pill"
                            size="sm"
                            className={styles.roleBadge}
                            title={chat.delegationRole.label}
                            data-slot="delegation-role"
                        >
                            {chat.delegationRole.label}
                        </Chip>
                    )}
                    {showJumpToLastPrompt && jumpToLastPrompt && (
                        <Button
                            variant="inline"
                            color="secondary"
                            className={styles.jumpToLastPrompt}
                            onPress={jumpToLastPrompt}
                        >
                            <ArrowUp aria-hidden />
                            <span className={styles.jumpLabel}>{m.desktop_conversation_jump_to_last_prompt()}</span>
                        </Button>
                    )}
                    {root.ui.compact && own && <ChatCheckoutBadge chat={own} />}
                    {root.ui.compact && (
                        <ChatUsageStatus
                            engine={subagent?.engine ?? (chat && (composerEngine(chat.id) ?? chat.engine))}
                        />
                    )}
                </div>
            </ContentColumn>
        </header>
    );
}

/**
 * The title of the chat the page is, which a double click turns into a field in its own place, as the title of a row in the chat list does: Enter or leaving the field
 * renames the chat, Escape keeps the name, and there is no button to save with.
 */
function ChatTitle({
    chat,
    label,
    isRenaming,
    onRenaming,
}: {
    chat: Chat;
    label: string;
    isRenaming: boolean;
    onRenaming: (isRenaming: boolean) => void;
}) {
    return isRenaming ? (
        <TitleField chat={chat} onDone={() => onRenaming(false)} />
    ) : (
        <span title={label} onDoubleClick={() => onRenaming(true)}>
            {label}
        </span>
    );
}

/** The `⋯` after the title, with the menu of the chat. */
function TitleMenu({ chat, onRename }: { chat: Chat; onRename: () => void }) {
    const project = useProjectState();
    const [isOpen, setIsOpen] = useState(false);
    const { actions } = useChatActions({ stateOf: () => project, isOpen: () => true, onRename });

    return (
        <PopoverTrigger isOpen={isOpen} onOpenChange={setIsOpen}>
            <Button
                variant="filling"
                size="sm"
                iconOnly
                className={styles.menu}
                aria-label={m.desktop_conversation_chat_actions()}
            >
                <More aria-hidden />
            </Button>
            <Popover placement="bottom start" spacing="xs">
                <ChatMenu chat={chat} actions={actions} onClose={() => setIsOpen(false)} />
            </Popover>
        </PopoverTrigger>
    );
}

function TitleField({ chat, onDone }: { chat: Chat; onDone: () => void }) {
    const root = useRootStore();
    const [title, setTitle] = useState(chat.title);
    const finished = useRef(false);

    const commit = () => {
        if (finished.current) return;
        finished.current = true;
        const next = title.trim();

        onDone();

        if (next && next !== chat.title) void perform(root, { type: 'chat.rename', chatId: chat.id, title: next });
    };

    return (
        <Input
            type="text"
            variant="inline"
            aria-label={m.desktop_conversation_chat_title()}
            className={styles.titleField}
            autoFocus
            autoSelect
            value={title}
            onChange={setTitle}
            onKeyDown={event => {
                if (event.nativeEvent.isComposing) return;

                if (event.key === 'Enter') {
                    event.preventDefault();
                    commit();
                } else if (event.key === 'Escape') {
                    event.preventDefault();
                    finished.current = true;
                    onDone();
                }
            }}
            onBlur={commit}
        />
    );
}
