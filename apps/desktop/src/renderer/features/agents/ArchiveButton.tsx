import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import {
    GridList,
    GridListHeader,
    GridListItem,
    GridListSection,
    listBoxItemDataShow,
    Menu,
    MenuItem,
    MenuSeparator,
    RowActionButton,
    RowControls,
} from '@clowdy/components/List';
import { Popover, PopoverScroll, PopoverTrigger } from '@clowdy/components/Popover';
import { Separator } from '@clowdy/components/Separator';
import { Text } from '@clowdy/components/Text';
import { Archive, ArrowDown, ArrowUp, More, Search, Trash } from '@clowdy/icons/14';
import { useLayoutEffect, useRef, useState } from 'react';

import { formatElapsed } from '../../shared';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { bringBack, openChat, unarchiveChat } from '../chats/archiveChat';
import { perform } from '../chats/commands';
import { deleteChat } from '../chats/deleteChat';
import { downloadChat } from '../chats/download';
import { isSideChat } from '../sideChats/sideChatsStore';
import styles from './ArchiveButton.module.css';
import { ancestorChats, archiveGroups, orchestratorOf } from './agentTree';
import { ChatIcon } from './ChatIcon';
import { RowFold } from './RowFold';

import type { Chat, ChatId } from '@clowdy/protocol';
import type { CSSProperties } from 'react';

/** The width of the list: the project menu's, wider than the column, where titles were cut short. */
const LIST_WIDTH = 280;

/** The worktree archive includes every archived thread, even when its parent is archived elsewhere. */
export function WorktreeArchiveButton({
    chats,
    label,
    isOpen,
    onOpenChange,
}: {
    chats: (Chat & { archivedAt: number })[];
    label: string;
    isOpen: boolean;
    onOpenChange: (open: boolean) => void;
}) {
    const rowRef = useRef<HTMLElement | null>(null);

    return (
        <PopoverTrigger isOpen={isOpen} onOpenChange={onOpenChange}>
            <Button
                ref={element => {
                    rowRef.current = element?.closest('[role="row"]') ?? null;
                }}
                variant="transparent"
                size="unset"
                className={styles.trigger}
                contentClassName={styles.triggerContent}
            >
                <span className={styles.triggerLabel}>{label}</span>
            </Button>
            <Popover triggerRef={rowRef} placement="bottom start" spacing="xs" width={LIST_WIDTH}>
                <ArchiveList chats={chats} onClose={() => onOpenChange(false)} showContext />
            </Popover>
        </PopoverTrigger>
    );
}

export function ArchiveList({
    chats,
    onClose,
    showContext = false,
    autoFocus = false,
}: {
    chats: (Chat & { archivedAt: number })[];
    onClose: () => void;
    showContext?: boolean;
    autoFocus?: boolean;
}) {
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const [menuOpenId, setMenuOpenId] = useState<ChatId | null>(null);
    const [query, setQuery] = useState('');
    const now = Date.now();
    const filter = query.trim().toLocaleLowerCase();
    const [folded, setFolded] = useState<Set<ChatId>>(() => new Set());
    const matches = chats.filter(chat => {
        const lineage = [chat, ...ancestorChats(project.chats, chat.id)];
        return (
            !lineage.some(isSideChat) && lineage.some(candidate => candidate.title.toLocaleLowerCase().includes(filter))
        );
    });
    // Include ancestors as context, even when they are active or belong to another scoped archive.
    const included = new Map<ChatId, Chat>();
    const latest = new Map<ChatId, number>();
    for (const chat of matches) {
        for (const candidate of [chat, ...ancestorChats(project.chats, chat.id)]) {
            included.set(candidate.id, candidate);
            latest.set(candidate.id, Math.max(latest.get(candidate.id) ?? 0, chat.archivedAt));
        }
    }
    const children = new Map<ChatId, Chat[]>();
    const roots: (Chat & { archivedAt: number })[] = [];
    for (const chat of included.values()) {
        if (chat.parentChatId && included.has(chat.parentChatId)) {
            const siblings = children.get(chat.parentChatId) ?? [];
            siblings.push(chat);
            children.set(chat.parentChatId, siblings);
        } else {
            roots.push({ ...chat, archivedAt: latest.get(chat.id)! });
        }
    }
    roots.sort((a, b) => b.archivedAt - a.archivedAt);
    for (const siblings of children.values()) siblings.sort((a, b) => latest.get(b.id)! - latest.get(a.id)!);
    const groups = archiveGroups(roots, now);
    const scoped = new Set(chats.map(chat => chat.id));
    const rows = (chat: Chat, depth: number): { chat: Chat; depth: number }[] => [
        { chat, depth },
        ...(folded.has(chat.id) ? [] : (children.get(chat.id) ?? []).flatMap(child => rows(child, depth + 1))),
    ];

    return (
        <>
            <Input
                type="text"
                size="sm"
                variant="inline"
                className={styles.search}
                autoFocus={autoFocus}
                aria-label="Search archived chats"
                placeholder="Search chats"
                value={query}
                onChange={value => {
                    setQuery(value);
                    setFolded(new Set());
                }}
            >
                <Search slot="prefix" aria-hidden size={14} />
            </Input>
            <Separator spacing="xs" />
            {chats.length === 0 ? (
                <Text variant="sm" color="secondary" className={styles.empty}>
                    No archived chats
                </Text>
            ) : matches.length === 0 ? (
                <Text variant="sm" color="secondary" className={styles.empty}>
                    No matching chats
                </Text>
            ) : (
                <PopoverScroll maxHeight={360}>
                    <GridList
                        aria-label="Archived chats"
                        size="sm"
                        className={styles.list}
                        onAction={key => {
                            onClose();
                            void openChat(root, project, ui, String(key));
                        }}
                    >
                        {groups.map(group => (
                            <GridListSection key={group.id} aria-label={group.title}>
                                <GridListHeader>{group.title}</GridListHeader>
                                {group.chats
                                    .flatMap(rootChat => rows(included.get(rootChat.id)!, 0))
                                    .map(({ chat, depth }) => {
                                        const run = orchestratorOf(chat, project.runs);
                                        const hasChildren = (children.get(chat.id)?.length ?? 0) > 0;
                                        const icon = (
                                            <ChatIcon
                                                chat={chat}
                                                run={run}
                                                unread={ui.hasUnreadChatCompletion(
                                                    chat,
                                                    run,
                                                    root.activity.chatCompletions
                                                )}
                                            />
                                        );
                                        const archived = scoped.has(chat.id) && chat.archivedAt !== undefined;

                                        return (
                                            <GridListItem
                                                key={chat.id}
                                                id={chat.id}
                                                text={chat.title}
                                                data-open={menuOpenId === chat.id || undefined}
                                                className={styles.row}
                                                style={{ '--depth': depth } as CSSProperties}
                                                icon={
                                                    hasChildren ? (
                                                        <RowFold
                                                            label={`${folded.has(chat.id) ? 'Expand' : 'Collapse'} ${chat.title}`}
                                                            isExpanded={!folded.has(chat.id)}
                                                            icon={icon}
                                                            revealOnFocus
                                                            tabIndex={0}
                                                            onToggle={() =>
                                                                setFolded(previous => {
                                                                    const next = new Set(previous);
                                                                    if (next.has(chat.id)) next.delete(chat.id);
                                                                    else next.add(chat.id);
                                                                    return next;
                                                                })
                                                            }
                                                        />
                                                    ) : (
                                                        icon
                                                    )
                                                }
                                                endAffix={
                                                    archived ? (
                                                        <ArchivedEnd
                                                            chat={chat}
                                                            isOpen={menuOpenId === chat.id}
                                                            onOpenChange={open => setMenuOpenId(open ? chat.id : null)}
                                                            ago={formatElapsed(now - chat.archivedAt!)}
                                                            onDownload={() =>
                                                                void downloadChat(
                                                                    root.transportFor({
                                                                        projectId: project.id,
                                                                        chatId: chat.id,
                                                                    }),
                                                                    chat
                                                                )
                                                            }
                                                            onUnarchive={() =>
                                                                void (showContext
                                                                    ? bringBack(root, project, chat)
                                                                    : unarchiveChat(root, chat))
                                                            }
                                                            onPromote={
                                                                chat.parentChatId
                                                                    ? () =>
                                                                          void perform(root, {
                                                                              type: 'chat.promote',
                                                                              chatId: chat.id,
                                                                          })
                                                                    : undefined
                                                            }
                                                            onDelete={() => {
                                                                onClose();
                                                                deleteChat(
                                                                    root,
                                                                    chat,
                                                                    run !== undefined,
                                                                    project.threadsBelow(chat.id).length
                                                                );
                                                            }}
                                                        />
                                                    ) : undefined
                                                }
                                            >
                                                <span className={styles.level}>{`Level ${depth + 1}`}</span>
                                                <ArchivedChatTitle title={chat.title} />
                                            </GridListItem>
                                        );
                                    })}
                            </GridListSection>
                        ))}
                    </GridList>
                </PopoverScroll>
            )}
        </>
    );
}

function ArchivedChatTitle({ title }: { title: string }) {
    const ref = useRef<HTMLSpanElement>(null);
    const [overflows, setOverflows] = useState(false);

    useLayoutEffect(() => {
        const element = ref.current;

        if (!element) return;

        const measure = () => setOverflows(element.scrollWidth > element.clientWidth);

        measure();

        if (typeof ResizeObserver === 'undefined') return;

        const observer = new ResizeObserver(measure);

        observer.observe(element);

        return () => observer.disconnect();
    }, [title]);

    return (
        <span ref={ref} className={styles.title} data-overflow={overflows || undefined} title={title}>
            {title}
        </span>
    );
}

interface ArchivedEndProps {
    chat: Chat;
    isOpen: boolean;
    onOpenChange: (isOpen: boolean) => void;
    ago: string;
    onDownload: () => void;
    onUnarchive: () => void;
    onPromote?: () => void;
    onDelete: () => void;
}

/**
 * The end of an archived chat's row: how long ago it was put away, and the `⋯` menu with what can be done to it. They share one room, the time at rest and
 * the button in its place when the row is hovered, focused or has its menu open, so the row has no gap where the button waits.
 */
function ArchivedEnd({
    chat,
    isOpen,
    onOpenChange,
    ago,
    onDownload,
    onUnarchive,
    onPromote,
    onDelete,
}: ArchivedEndProps) {
    return (
        <RowControls className={styles.end}>
            <Text variant="xs" color="secondary" className={styles.time} data-show={listBoxItemDataShow.itemRest}>
                {ago}
            </Text>
            <PopoverTrigger isOpen={isOpen} onOpenChange={onOpenChange}>
                <RowActionButton
                    icon={<More />}
                    label={`Actions of ${chat.title}`}
                    tooltip={null}
                    // Kept while the menu is open, though the pointer has left the row.
                    data-show={isOpen ? undefined : listBoxItemDataShow.itemBoth}
                />
                <Popover placement="bottom end" spacing="xs">
                    <PopoverScroll>
                        <Menu
                            aria-label="Archived chat actions"
                            size="sm"
                            onAction={key => {
                                onOpenChange(false);

                                if (key === 'unarchive') onUnarchive();
                                else if (key === 'download') onDownload();
                                else if (key === 'promote') onPromote?.();
                                else if (key === 'delete') onDelete();
                            }}
                        >
                            <MenuItem id="unarchive" icon={<Archive />} textValue="Unarchive">
                                Unarchive
                            </MenuItem>
                            <MenuItem id="download" icon={<ArrowDown />} text="Download" />
                            {onPromote && (
                                <MenuItem id="promote" icon={<ArrowUp />} textValue="Move to root chats">
                                    Move to root chats
                                </MenuItem>
                            )}
                            <MenuSeparator />
                            <MenuItem id="delete" icon={<Trash />} textValue="Delete" isDanger>
                                Delete
                            </MenuItem>
                        </Menu>
                    </PopoverScroll>
                </Popover>
            </PopoverTrigger>
        </RowControls>
    );
}
