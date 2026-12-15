import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { For } from '@clowdy/components/For';
import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { Popover, PopoverScroll, useContextMenu } from '@clowdy/components/Popover';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Show } from '@clowdy/components/Show';
import { Badge } from '@clowdy/components/Tag';
import { Text } from '@clowdy/components/Text';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { Merge, MergeCancel, More, Plus, Settings, Split, Version } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useCallback, useId, useRef, useState } from 'react';

import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { tildePath } from '../../shared/displayPath';
import { homeFolder } from '../../shared/homeFolder';
import { ProjectProvider, ProjectUiProvider, useRootStore } from '../../stores';
import { ArchiveList } from '../agents/ArchiveButton';
import { worktreeLabel } from '../agents/workspaceChoice';
import { canRemove } from './confirmTidyWorktrees';
import styles from './ManageWorktrees.module.css';
import { WorktreeMenu } from './WorktreeMenu';
import { changesLabel, worktreeMark } from './worktreeView';

import type {
    Chat,
    ChatId,
    FolderWorktrees,
    ProjectFolder,
    ProjectId,
    WorktreeChat,
    WorktreeInfo,
} from '@clowdy/protocol';
import type { ReactNode } from 'react';

/** What a row asks its dialog to do: the dialog closes itself for the ones that leave it. */
export interface WorktreeRowActions {
    /** A new-chat draft in the worktree, or in the folder's own checkout for the first row of a group. */
    onNewChat: (folder: ProjectFolder, worktree: WorktreeInfo) => void;
    onOpenChat: (chatId: ChatId) => void;
    /** Remove: asks first, and what it asks follows the worktree. Never called for the folder's own checkout, or while the daemon gives a reason against it (`blocked`). */
    onRemove: (group: FolderWorktrees, worktree: WorktreeInfo) => void;
}

interface WorktreeSelection {
    isSelected: (row: WorktreeInfo) => boolean;
    onChange: (row: WorktreeInfo, checked: boolean) => void;
}

interface WorktreeRowProps extends WorktreeRowActions {
    selection?: WorktreeSelection;
    setupAction?: ReactNode;
    projectId: ProjectId;
    group: FolderWorktrees;
    folder: ProjectFolder;
    worktree: WorktreeInfo;
}

function WorktreeChats({ chats, onOpenChat }: { chats: WorktreeChat[]; onOpenChat: (chatId: ChatId) => void }) {
    return (
        <MenuTrigger>
            <Button variant="inline" className={styles.chatCount}>
                {m.desktop_workspace_chat_count({ count: chats.length })}
            </Button>
            <Popover placement="bottom start" spacing="xs" width={280}>
                <PopoverScroll maxHeight={280}>
                    <Menu aria-label={m.desktop_workspace_active_chats_in_this_worktree()} size="sm">
                        <For each={chats}>
                            {chat => (
                                <MenuItem
                                    key={chat.id}
                                    id={chat.id}
                                    text={chat.title}
                                    onAction={() => onOpenChat(chat.id)}
                                />
                            )}
                        </For>
                    </Menu>
                </PopoverScroll>
            </Popover>
        </MenuTrigger>
    );
}

const WorktreeArchive = observer(function WorktreeArchive({
    projectId,
    chats,
    onClose,
    onOpenChat,
}: {
    projectId: ProjectId;
    chats: WorktreeChat[];
    onClose: () => void;
    onOpenChat: (chatId: ChatId) => void;
}) {
    const root = useRootStore();
    const project = root.projectState(projectId);
    if (!project || project.status === 'failed') {
        return (
            <div className={styles.archiveNotice}>
                <Text variant="sm" color="secondary" role="status">
                    {m.desktop_worktree_chats_load_failed()}
                </Text>
                {project && (
                    <Button variant="inline" size="xs" onPress={() => void project.load()}>
                        {m.desktop_try_again()}
                    </Button>
                )}
            </div>
        );
    }
    if (project.status === 'loading') {
        return (
            <Text variant="sm" color="secondary" className={styles.archiveNotice} role="status">
                {m.desktop_worktree_chats_loading()}
            </Text>
        );
    }
    const ids = new Set(chats.map(chat => chat.id));
    const archived = project.chatList.filter(
        (chat): chat is Chat & { archivedAt: number } => ids.has(chat.id) && chat.archivedAt !== undefined
    );
    return (
        <ProjectProvider value={project}>
            <ProjectUiProvider value={root.projectUi(projectId)}>
                <ArchiveList chats={archived} onClose={onClose} onOpenChat={onOpenChat} showContext />
            </ProjectUiProvider>
        </ProjectProvider>
    );
});

/** Branch and facts shared by both modes. */
function WorktreeRowSummary({
    worktree,
    onOpenChat,
}: {
    worktree: WorktreeInfo;
    onOpenChat: (chatId: ChatId) => void;
}) {
    const transport = useOptionalPlaceTransport();
    const label = worktreeLabel(worktree);
    const path = tildePath(worktree.path, homeFolder.forTransport(transport));
    const activeChats = worktree.chats.filter(chat => !chat.archived);
    const archivedCount = worktree.chats.length - activeChats.length;
    return (
        <span className={styles.text}>
            <span className={styles.title}>
                <Tooltip content={path} placement="top start" wrapTrigger>
                    <Text variant="md" weight="medium" truncate>
                        {label}
                    </Text>
                </Tooltip>
                {worktree.main && <WorktreeStatus worktree={worktree} />}
            </span>
            {(worktree.changes > 0 || worktree.chats.length > 0) && (
                <span className={styles.facts}>
                    {!worktree.missing && worktree.changes > 0 && (
                        <Text variant="sm" color="secondary">
                            {changesLabel(worktree.changes)}
                        </Text>
                    )}
                    {activeChats.length > 0 && (
                        <Text as="span" variant="sm" color="secondary" className={styles.chatFact}>
                            <WorktreeChats chats={activeChats} onOpenChat={onOpenChat} />
                        </Text>
                    )}
                    {archivedCount > 0 && (
                        <Text variant="sm" color="secondary">
                            {m.desktop_settings_archived_chat_count({ count: archivedCount })}
                        </Text>
                    )}
                </span>
            )}
        </span>
    );
}

function WorktreeStatus({ worktree }: { worktree: WorktreeInfo }) {
    const mark = worktreeMark(worktree);
    if (!mark) return null;
    const MarkIcon = mark.merged ? Merge : MergeCancel;
    return (
        <Badge
            size="xs"
            color={mark.merged ? 'accent' : mark.color}
            textValue={mark.label}
            tooltip={mark.tip}
            icon={mark.merged !== undefined ? <MarkIcon className={styles.markIcon} aria-hidden="true" /> : undefined}
        >
            {mark.label}
        </Badge>
    );
}

/** One stable row in either management or selection mode. */
export function WorktreeRow({
    projectId,
    group,
    folder,
    worktree,
    onNewChat,
    onOpenChat,
    onRemove,
    selection,
    setupAction,
}: WorktreeRowProps) {
    const label = worktreeLabel(worktree);
    const contextMenu = useContextMenu();
    const root = useRootStore();
    const actionsRef = useRef<HTMLButtonElement>(null);
    const [menuOpen, setMenuOpen] = useState(false);
    const [archiveOpen, setArchiveOpen] = useState(false);
    const openArchive = () => {
        root.prepareProject(root.uiProjectIdFor(projectId));
        setMenuOpen(false);
        setArchiveOpen(true);
    };

    return (
        <>
            <li
                className={styles.row}
                data-worktree-path={worktree.path}
                data-main={worktree.main || undefined}
                data-missing={worktree.missing || undefined}
                data-tidy={selection ? true : undefined}
                {...contextMenu.areaProps}
            >
                <span className={styles.icon}>
                    {selection ? (
                        <Checkbox
                            size="sm"
                            isDisabled={!canRemove(worktree)}
                            isSelected={selection.isSelected(worktree)}
                            aria-label={m.desktop_remove_worktree_path({ name: label, path: worktree.path })}
                            onChange={checked => selection.onChange(worktree, checked)}
                        />
                    ) : worktree.main ? (
                        <Version aria-hidden="true" />
                    ) : (
                        <Split aria-hidden="true" />
                    )}
                </span>
                <WorktreeRowSummary worktree={worktree} onOpenChat={onOpenChat} />
                <span className={styles.trailing}>
                    {!worktree.main && <WorktreeStatus worktree={worktree} />}
                    {setupAction}
                    <Popover
                        triggerRef={actionsRef}
                        isOpen={archiveOpen}
                        onOpenChange={setArchiveOpen}
                        placement="bottom end"
                        spacing="xs"
                        width={280}
                    >
                        <WorktreeArchive
                            projectId={projectId}
                            chats={worktree.chats}
                            onClose={() => setArchiveOpen(false)}
                            onOpenChat={onOpenChat}
                        />
                    </Popover>
                    <MenuTrigger isOpen={menuOpen} onOpenChange={setMenuOpen}>
                        <Button
                            ref={actionsRef}
                            variant="filling"
                            size="sm"
                            iconOnly
                            aria-label={m.desktop_more_named({ name: label })}
                            tooltip={m.desktop_workspace_more()}
                        >
                            <More />
                        </Button>
                        <Popover placement="bottom end" spacing="xs" width={260}>
                            <WorktreeMenu
                                projectId={projectId}
                                group={group}
                                folder={folder}
                                worktree={worktree}
                                onNewChat={onNewChat}
                                onRemove={onRemove}
                                onOpenArchive={openArchive}
                            />
                        </Popover>
                    </MenuTrigger>
                </span>
            </li>
            <Show when={contextMenu.isOpen}>
                <Popover {...contextMenu.popoverProps} placement="bottom start" spacing="xs" width={260}>
                    <WorktreeMenu
                        projectId={projectId}
                        group={group}
                        folder={folder}
                        worktree={worktree}
                        onNewChat={onNewChat}
                        onRemove={onRemove}
                        onOpenArchive={openArchive}
                        onClose={contextMenu.close}
                    />
                </Popover>
            </Show>
        </>
    );
}

/** One folder of the project: its name, and its worktrees in a card, the folder's own checkout first. */
export function WorktreeGroup({
    projectId,
    group,
    folder,
    onCreate,
    onSetup,
    scrollToFolder,
    selection,
    ...actions
}: Omit<WorktreeRowProps, 'worktree' | 'setupAction'> & {
    onCreate?: () => void;
    onSetup?: () => void;
    scrollToFolder: boolean;
}) {
    const headingId = useId();
    const scrollToHeading = useCallback(
        (heading: HTMLHeadingElement | null) => {
            if (scrollToFolder) heading?.scrollIntoView({ block: 'nearest' });
        },
        [scrollToFolder]
    );
    const setupAction = onSetup && (
        <Button
            variant="filling"
            size="sm"
            aria-label={m.desktop_worktree_settings_named({ name: group.name })}
            onPress={onSetup}
        >
            <Settings aria-hidden="true" />
            {m.desktop_worktree_settings_open()}
        </Button>
    );

    return (
        <section className={styles.group} aria-labelledby={headingId} data-folder-id={group.folderId}>
            <Text
                as="h3"
                ref={scrollToHeading}
                id={headingId}
                variant="heading-5"
                className={styles.groupTitle}
                truncate
                title={group.name}
            >
                {group.name}
            </Text>
            {!group.isRepository ? (
                <SettingsLayout.Card>
                    <SettingsLayout.Row title={m.desktop_workspace_this_folder_is_not_a_git_repository()}>
                        {setupAction}
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            ) : (
                <>
                    <ul className={styles.card}>
                        <For each={group.worktrees}>
                            {worktree => (
                                <WorktreeRow
                                    key={worktree.path}
                                    projectId={projectId}
                                    group={group}
                                    folder={folder}
                                    worktree={worktree}
                                    selection={selection}
                                    setupAction={worktree.main ? setupAction : undefined}
                                    {...actions}
                                />
                            )}
                        </For>
                    </ul>
                    {onCreate && (
                        <SettingsLayout.ListActions>
                            <Button color="contrast" size="sm" onPress={onCreate}>
                                <Plus aria-hidden="true" />
                                {m.desktop_workspace_new_worktree()}
                            </Button>
                        </SettingsLayout.ListActions>
                    )}
                </>
            )}
        </section>
    );
}
