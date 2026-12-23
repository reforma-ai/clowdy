import { Button } from '@clowdy/components/Button';
import { MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown, Folder, WorktreeFolder } from '@clowdy/icons/14';
import { useRef, useState } from 'react';

import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { tildePath } from '../../shared/displayPath';
import { homeFolder } from '../../shared/homeFolder';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { ArchiveList } from '../agents/ArchiveButton';
import { ancestorChats } from '../agents/agentTree';
import { openNewChatIn } from '../agents/openNewChat';
import { chatWorktreeKey, worktreeKey } from '../agents/worktreeCards';
import { PathMenu, placeTarget } from '../openWith';
import { isSideChat } from '../sideChats/sideChatsStore';
import { worktreeMenuExtras } from '../worktrees/worktreeMenuExtras';
import styles from './SummaryEnvironment.module.css';
import { useCloseSummary } from './summaryContext';

import type { Chat } from '@clowdy/protocol';
import type { SummaryGit } from './useSummaryGit';

/** The checkout in the Workspace header, with the same worktree actions as the Chats list. */
export function WorkspaceMenuButton({ git, pending }: { git: SummaryGit; pending: boolean }) {
    const closeSummary = useCloseSummary();
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const transport = useOptionalPlaceTransport();
    const { place } = git;
    const { folder, workspace } = place;
    const buttonRef = useRef<HTMLButtonElement>(null);
    const [menuOpen, setMenuOpen] = useState(false);
    const [archiveOpen, setArchiveOpen] = useState(false);
    const target = placeTarget(project.id, place, '', 'directory');
    const status = git.facts?.status.value;
    const head = status?.isRepository === true ? status.head : undefined;
    const checkoutName = head?.kind === 'detached' ? head.commit.slice(0, 7) : head?.name;
    const label = workspace ? (checkoutName ?? (status === undefined ? workspace.branch : undefined)) : undefined;
    const key = workspace && worktreeKey(folder.id, workspace.path);
    const archived =
        archiveOpen && workspace
            ? project.chatList
                  .filter(
                      (chat): chat is Chat & { archivedAt: number } =>
                          chat.archivedAt !== undefined &&
                          (chat.workspace?.id === workspace.id || chatWorktreeKey(chat) === key) &&
                          !isSideChat(chat) &&
                          !ancestorChats(project.chats, chat.id).some(isSideChat)
                  )
                  .sort((a, b) => b.archivedAt - a.archivedAt)
            : [];
    const chatActions = workspace && {
        onNewChat: () => {
            const daemonId = root.resolveDaemonId({ projectId: project.id, workspaceId: workspace.id });
            openNewChatIn(project, ui, folder, workspace, daemonId === root.daemons.primaryId ? null : daemonId);
        },
        onArchive: () => setArchiveOpen(true),
    };

    if (pending) {
        // The chat stands in the project folder until its worktree is made.
        const path = tildePath(folder.path, homeFolder.forTransport(transport));
        return (
            <Text variant="xs" color="secondary" truncate title={path}>
                {path}
            </Text>
        );
    }

    return (
        <>
            <span
                className={styles.trigger}
                onContextMenu={event => {
                    if (!buttonRef.current?.contains(event.target as Node)) return;
                    event.preventDefault();
                    setMenuOpen(true);
                }}
            >
                <MenuTrigger isOpen={menuOpen} onOpenChange={setMenuOpen}>
                    <Button ref={buttonRef} size="xs" variant="filling" truncate>
                        {workspace ? <WorktreeFolder aria-hidden="true" /> : <Folder aria-hidden="true" />}
                        <Text truncate>{label ?? git.folderName}</Text>
                        <ChevronDown aria-hidden="true" />
                    </Button>
                    <Popover placement="bottom end" spacing="xs" width={workspace ? undefined : 280}>
                        <PathMenu
                            target={target}
                            onClose={() => {
                                setMenuOpen(false);
                                if (!workspace) closeSummary();
                            }}
                            label={
                                workspace
                                    ? m.desktop_conversation_worktree_actions()
                                    : m.desktop_conversation_folder_actions()
                            }
                            chatActions={chatActions}
                            extra={
                                workspace &&
                                worktreeMenuExtras({
                                    root,
                                    projectId: project.id,
                                    folderId: folder.id,
                                    path: target.path,
                                    workspaceId: workspace.id,
                                    previewLabel: git.branch,
                                })
                            }
                        />
                    </Popover>
                </MenuTrigger>
            </span>
            {workspace && archiveOpen && (
                <Popover
                    triggerRef={buttonRef}
                    isOpen
                    onOpenChange={setArchiveOpen}
                    placement="bottom end"
                    spacing="xs"
                    width={280}
                >
                    <ArchiveList chats={archived} onClose={() => setArchiveOpen(false)} showContext autoFocus />
                </Popover>
            )}
        </>
    );
}
