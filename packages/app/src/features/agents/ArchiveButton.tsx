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
import {
    elementScrollAxisSource,
    ScrollChromeBars,
    ScrollChromeRoot,
    useScrollChrome,
} from '@clowdy/components/Scrollable';
import { Separator } from '@clowdy/components/Separator';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Archive, ArrowDown, ArrowUp, More, Search, Trash } from '@clowdy/icons/14';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Collection } from 'react-aria-components';

import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { formatElapsed } from '../../shared';
import { ProjectProvider, useProjectState, useProjectUi, useRootStore } from '../../stores';
import { bringBack, openChat, unarchiveChat } from '../chats/archiveChat';
import { perform } from '../chats/commands';
import { deleteChat } from '../chats/deleteChat';
import { downloadChat } from '../chats/download';
import styles from './ArchiveButton.module.css';
import { ancestorChats, archiveGroups, belongsToSideChat, orchestratorOf } from './agentTree';
import { ChatIcon } from './ChatIcon';
import { RowFold } from './RowFold';

import type { Chat, ChatId } from '@clowdy/protocol';
import type { CSSProperties, ReactNode } from 'react';
import type { SpaceArchiveSource } from './SpaceMenu';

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
    sources,
    onClose,
    onOpenChat,
    showContext = false,
    autoFocus = false,
    isLoading = false,
    error,
}: {
    chats: (Chat & { archivedAt: number })[];
    sources?: readonly SpaceArchiveSource[];
    onClose: () => void;
    onOpenChat?: (chatId: ChatId) => void;
    showContext?: boolean;
    autoFocus?: boolean;
    isLoading?: boolean;
    error?: string;
}) {
    const root = useRootStore();
    const contextProject = useProjectState();
    const ui = useProjectUi();
    const [menuOpenId, setMenuOpenId] = useState<ChatId | null>(null);
    const [query, setQuery] = useState('');
    const now = Date.now();
    const filter = query.trim().toLocaleLowerCase();
    const [toggled, setToggled] = useState<Set<ChatId>>(() => new Set());
    const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
    // A phone has no Ask to open one in.
    const withSideChats = root.ui.hasPanelTab('sideChats');
    const trees = sources
        ? sources.map(source => ({
              source,
              tree: archiveTree(source.chats, source.state.chats, filter, now, withSideChats),
          }))
        : [{ source: undefined, tree: archiveTree(chats, contextProject.chats, filter, now, withSideChats) }];
    const groups = trees.flatMap(({ source, tree }) =>
        tree.groups.map(group => ({
            ...group,
            id: `${source?.daemonId ?? ''}:${group.id}`,
            title:
                source && sources && sources.length > 1
                    ? `${root.daemonLabel(source.daemonId)}, ${group.title}`
                    : group.title,
        }))
    );
    const children = new Map(trees.flatMap(({ tree }) => [...tree.children]));
    const included = new Map(trees.flatMap(({ tree }) => [...tree.included]));
    const scoped = new Map(trees.flatMap(({ tree }) => [...tree.scoped]));
    const ownerOf = (chatId: ChatId) => sources?.find(source => source.state.chats.has(chatId));
    // Search opens matching paths. A manual toggle applies only to the current query.
    const isExpanded = (id: ChatId) => toggled.has(id) !== Boolean(filter);
    const rowsFor = (roots: readonly Chat[]) => {
        const rows: ArchiveRow[] = [];
        const append = (chat: Chat, depth: number) => {
            rows.push({ id: chat.id, chat, depth });
            if (isExpanded(chat.id)) {
                for (const child of children.get(chat.id) ?? []) append(child, depth + 1);
            }
        };
        for (const rootChat of roots) append(included.get(rootChat.id)!, 0);
        return rows;
    };

    return (
        <>
            <Input
                type="text"
                size="sm"
                variant="inline"
                className={styles.search}
                autoFocus={autoFocus}
                aria-label={m.desktop_conversation_search_archived_chats()}
                placeholder={m.desktop_conversation_search_chats()}
                value={query}
                onChange={value => {
                    setQuery(value);
                    setToggled(new Set());
                    if (viewport) viewport.scrollTop = 0;
                }}
            >
                <Search slot="prefix" aria-hidden size={14} />
            </Input>
            <Separator spacing="xs" />
            {chats.length === 0 && error ? (
                <Text variant="sm" color="secondary" className={styles.empty}>
                    {error}
                </Text>
            ) : chats.length === 0 && isLoading ? (
                <Text variant="sm" color="secondary" className={styles.empty}>
                    {m.desktop_worktree_chats_loading()}
                </Text>
            ) : chats.length === 0 ? (
                <Text variant="sm" color="secondary" className={styles.empty}>
                    {m.desktop_no_archived_chats()}
                </Text>
            ) : groups.length === 0 ? (
                <Text variant="sm" color="secondary" className={styles.empty}>
                    {m.desktop_no_matching_chats()}
                </Text>
            ) : (
                <ArchiveScroll viewport={viewport}>
                    <GridList
                        ref={setViewport}
                        virtualized
                        aria-label={m.desktop_conversation_archived_chats()}
                        size="sm"
                        className={styles.list}
                        onAction={key => {
                            onClose();
                            if (onOpenChat) onOpenChat(String(key));
                            else void openChat(root, ownerOf(String(key))?.state ?? contextProject, ui, String(key));
                        }}
                    >
                        {groups.map(group => (
                            <GridListSection key={group.id} id={`archive-${group.id}`} aria-label={group.title}>
                                <GridListHeader>{group.title}</GridListHeader>
                                <Collection items={rowsFor(group.chats)}>
                                    {({ chat, depth }) => {
                                        const hasChildren = (children.get(chat.id)?.length ?? 0) > 0;
                                        const owner = ownerOf(chat.id);
                                        const project = owner?.state ?? contextProject;
                                        const icon = (
                                            <ProjectProvider value={project}>
                                                <ArchiveChatIcon chat={chat} />
                                            </ProjectProvider>
                                        );
                                        const archivedAt = scoped.get(chat.id);
                                        const expanded = isExpanded(chat.id);

                                        return (
                                            <GridListItem
                                                id={chat.id}
                                                text={chat.title}
                                                data-open={menuOpenId === chat.id || undefined}
                                                className={styles.row}
                                                style={{ '--depth': depth } as CSSProperties}
                                                icon={
                                                    hasChildren ? (
                                                        <RowFold
                                                            label={`${expanded ? m.desktop_conversation_collapse() : m.desktop_conversation_expand()} ${chat.title}`}
                                                            isExpanded={expanded}
                                                            icon={icon}
                                                            revealOnFocus
                                                            touchAlways
                                                            tabIndex={0}
                                                            onToggle={() =>
                                                                setToggled(previous => {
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
                                                    archivedAt !== undefined ? (
                                                        <ProjectProvider value={project}>
                                                            <PlaceTransportProvider
                                                                value={
                                                                    owner?.transport ??
                                                                    root.transportFor({ projectId: project.id })
                                                                }
                                                            >
                                                                <ArchivedEnd
                                                                    chat={chat}
                                                                    isOpen={menuOpenId === chat.id}
                                                                    onOpenChange={open =>
                                                                        setMenuOpenId(open ? chat.id : null)
                                                                    }
                                                                    ago={formatElapsed(now - archivedAt)}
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
                                                                        void (belongsToSideChat(project.chats, chat)
                                                                            ? openChat(root, project, ui, chat.id)
                                                                            : showContext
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
                                                                            orchestratorOf(chat, project.runs) !==
                                                                                undefined,
                                                                            project.threadsBelow(chat.id).length,
                                                                            project
                                                                        );
                                                                    }}
                                                                />
                                                            </PlaceTransportProvider>
                                                        </ProjectProvider>
                                                    ) : undefined
                                                }
                                            >
                                                <span className={styles.level}>{`Level ${depth + 1}`}</span>
                                                <ArchivedChatTitle title={chat.title} />
                                            </GridListItem>
                                        );
                                    }}
                                </Collection>
                            </GridListSection>
                        ))}
                    </GridList>
                </ArchiveScroll>
            )}
        </>
    );
}

interface ArchiveRow {
    id: ChatId;
    chat: Chat;
    depth: number;
}

function archiveTree(
    chats: readonly (Chat & { archivedAt: number })[],
    allChats: ReadonlyMap<ChatId, Chat>,
    filter: string,
    now: number,
    withSideChats: boolean
) {
    const scoped = new Map(chats.map(chat => [chat.id, chat.archivedAt]));
    const included = new Map<ChatId, Chat>();
    const latest = new Map<ChatId, number>();

    // Include ancestors as context, even when they are active or belong to another scoped archive.
    for (const chat of chats) {
        const lineage = [chat, ...ancestorChats(allChats, chat.id)];
        if (!withSideChats && belongsToSideChat(allChats, chat)) continue;
        if (filter && !lineage.some(candidate => candidate.title.toLocaleLowerCase().includes(filter))) continue;

        for (const candidate of lineage) {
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

    return { groups: archiveGroups(roots, now), children, included, scoped };
}

/** The virtualized list owns overflow. Use its viewport for the popover's scrollbar. */
function ArchiveScroll({ viewport, children }: { viewport: HTMLDivElement | null; children: ReactNode }) {
    const verticalSource = useMemo(() => elementScrollAxisSource(() => viewport, 'vertical'), [viewport]);
    const chrome = useScrollChrome({ verticalSource, sourceKey: viewport });

    return (
        <ScrollChromeRoot rootRef={chrome.rootRef} vertical rootPointerHandlers={chrome.rootPointerHandlers}>
            {children}
            <ScrollChromeBars vertical setScrollbarV={chrome.setScrollbarV} onPointerDown={chrome.handlePointerDown} />
        </ScrollChromeRoot>
    );
}

function ArchiveChatIcon({ chat }: { chat: Chat }) {
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const run = orchestratorOf(chat, project.runs);
    const daemonId = root.resolveDaemonId({ projectId: chat.projectId, chatId: chat.id });
    const chatCompletions = root.activity.chatCompletionsForDaemon(daemonId);

    return <ChatIcon chat={chat} run={run} unread={ui.hasUnreadChatCompletion(chat, run, chatCompletions)} />;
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
                    label={m.desktop_actions_of_name({ name: chat.title })}
                    tooltip={null}
                    // Kept while the menu is open, though the pointer has left the row.
                    data-show={isOpen ? undefined : listBoxItemDataShow.itemBoth}
                />
                <Popover placement="bottom end" spacing="xs">
                    <PopoverScroll>
                        <Menu
                            aria-label={m.desktop_conversation_archived_chat_actions()}
                            size="sm"
                            onAction={key => {
                                onOpenChange(false);

                                if (key === 'unarchive') onUnarchive();
                                else if (key === 'download') onDownload();
                                else if (key === 'promote') onPromote?.();
                                else if (key === 'delete') onDelete();
                            }}
                        >
                            <MenuItem id="unarchive" icon={<Archive />} textValue={m.desktop_chat_unarchive()}>
                                {m.desktop_chat_unarchive()}
                            </MenuItem>
                            <MenuItem id="download" icon={<ArrowDown />} text={m.desktop_settings_copy_download()} />
                            {onPromote && (
                                <MenuItem id="promote" icon={<ArrowUp />} textValue={m.desktop_chat_move_root()}>
                                    {m.desktop_chat_move_root()}
                                </MenuItem>
                            )}
                            <MenuSeparator />
                            <MenuItem id="delete" icon={<Trash />} textValue={m.common_delete()} isDanger>
                                {m.common_delete()}
                            </MenuItem>
                        </Menu>
                    </PopoverScroll>
                </Popover>
            </PopoverTrigger>
        </RowControls>
    );
}
