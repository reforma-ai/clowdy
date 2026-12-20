import { Chip } from '@clowdy/components/Chip';
import { RowActionButton, RowControls } from '@clowdy/components/List';
import { Popover, PopoverTrigger, useContextMenu } from '@clowdy/components/Popover';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Archive, Folder, More, NewChat, WorktreeFolder } from '@clowdy/icons/14';
import { mainFolder } from '@clowdy/protocol';
import { useEffect, useRef, useState } from 'react';

import { PlaceTransportProvider, usePlaceTransport } from '../../daemon/usePlaceTransport';
import { StatusDot } from '../../shared';
import { displayError } from '../../shared/i18nDaemon';
import { ProjectProvider, ProjectUiProvider, useProjectState, useProjectUi, useRootStore } from '../../stores';
import { openInFiles } from '../files/openInFiles';
import { OpenWithMenu, useFolderGit, useFolderRepair } from '../openWith';
import { openInTerminal } from '../terminal/openInTerminal';
import { worktreeMenuExtras } from '../worktrees/worktreeMenuExtras';
import styles from './AgentList.module.css';
import { ArchiveList } from './ArchiveButton';
import { GroupHeader } from './GroupHeader';
import { samePath, worktreeLabel } from './workspaceChoice';

import type { Chat, ChatWorkspace } from '@clowdy/protocol';
import type { DragEvent, MouseEvent, ReactNode } from 'react';
import type { ThreadsActivity } from './agentTree';
import type { WorktreeCard } from './worktreeCards';

const placeRequests = new WeakMap<object, number>();

export function WorktreeCardHeader({
    card,
    pullRequestStatus,
    collapsed,
    activity,
    onToggle,
    onDragStart,
    id,
    onNewChat,
    archivedChats,
    folderBoundary,
    isChatMoveTarget,
}: {
    card: WorktreeCard;
    pullRequestStatus?: ReactNode;
    collapsed: boolean;
    activity?: ThreadsActivity;
    onToggle: () => void;
    onDragStart?: (event: DragEvent<HTMLElement>) => void;
    id?: string;
    onNewChat?: () => void;
    archivedChats: (Chat & { archivedAt: number })[];
    folderBoundary?: boolean;
    isChatMoveTarget?: boolean;
}) {
    const contextProject = useProjectState();
    const project = card.projectState ?? contextProject;
    const ui = useProjectUi();
    const contextTransport = usePlaceTransport({ projectId: project.id });
    const cardTransport = card.transport ?? contextTransport;
    const [menuOpen, setMenuOpen] = useState(false);
    const [archiveOpen, setArchiveOpen] = useState(false);
    const actionsRef = useRef<HTMLButtonElement>(null);
    const openArchive = () => {
        contextMenu.close();
        setMenuOpen(false);
        setArchiveOpen(true);
    };
    const contextMenu = useContextMenu();
    useEffect(() => contextMenu.close, [contextMenu.close]);
    const newChat =
        onNewChat ??
        (() =>
            ui.openDraft(
                [],
                card.folder.id === mainFolder(project.project).id ? null : card.folder.id,
                card.main ? null : { mode: 'existing', path: card.path },
                null,
                card.isLocal === false ? card.daemonId : null
            ));
    const branch = card.main
        ? undefined
        : (card.pending || card.missing) && !card.branch && !card.head
          ? m.desktop_conversation_worktree()
          : worktreeLabel(card);
    const title = branch ? `${card.folderName}, ${branch}` : card.folderName;
    const machineBadge =
        card.isLocal === false && card.machineName ? (
            <Chip
                size="xs"
                tone={
                    card.daemonStatus === 'revoked' ? 'danger' : card.daemonStatus === 'offline' ? 'warning' : 'neutral'
                }
                className={styles.worktreeMachine}
                tooltip={
                    card.daemonStatus === 'revoked'
                        ? (card.daemonError ?? m.desktop_conversation_workspace_access_was_revoked())
                        : card.daemonStatus === 'offline'
                          ? (card.daemonError ?? m.desktop_conversation_this_machine_is_offline())
                          : m.desktop_runs_on_name({ name: card.machineName })
                }
                data-machine-badge={card.daemonId}
            >
                {card.machineName}
            </Chip>
        ) : null;
    const status = card.pending
        ? m.desktop_conversation_worktree_not_prepared_yet()
        : card.missing
          ? m.desktop_conversation_worktree_no_longer_exists()
          : undefined;
    const openContextMenu = (event: MouseEvent) => {
        event.stopPropagation();
        setMenuOpen(false);
        contextMenu.areaProps.onContextMenu(event);
    };
    return (
        <GroupHeader
            id={id ?? card.key}
            text={title}
            collapsed={collapsed}
            onToggle={onToggle}
            icon={card.main ? <Folder aria-hidden="true" /> : <WorktreeFolder aria-hidden="true" />}
            name={
                <span
                    className={styles.worktreeTitle}
                    draggable={!!onDragStart && !card.main}
                    onDragStart={card.main ? undefined : onDragStart}
                >
                    <span className={`${styles.title} ${styles.worktreeFolder}`}>{card.folderName}</span>
                    {branch && (
                        <>
                            <span className={styles.worktreeDivider} aria-hidden="true" />
                            <span className={`${styles.title} ${styles.worktreeBranch}`}>{branch}</span>
                        </>
                    )}
                    {machineBadge}
                </span>
            }
            data-folder-boundary={folderBoundary || undefined}
            data-chat-move-place={id ?? card.key}
            data-chat-move-target={isChatMoveTarget || undefined}
            data-collapsed={collapsed || undefined}
            className={styles.worktreeHeader}
            data-missing={card.missing || undefined}
            data-pending={card.pending || undefined}
            data-open={menuOpen || contextMenu.isOpen || archiveOpen || undefined}
            onContextMenu={openContextMenu}
            endAffix={
                <RowControls className={styles.worktreeActions} onContextMenu={openContextMenu}>
                    {contextMenu.isOpen && (
                        <Popover {...contextMenu.popoverProps} placement="bottom start" spacing="xs">
                            <ProjectUiProvider value={ui}>
                                <ProjectProvider value={project}>
                                    <PlaceTransportProvider value={cardTransport}>
                                        <WorktreeCardMenu
                                            card={card}
                                            onClose={contextMenu.close}
                                            onNewChat={newChat}
                                            onArchive={openArchive}
                                        />
                                    </PlaceTransportProvider>
                                </ProjectProvider>
                            </ProjectUiProvider>
                        </Popover>
                    )}
                    <span className={styles.worktreeActionButtons}>
                        <Popover
                            triggerRef={actionsRef}
                            isOpen={archiveOpen}
                            onOpenChange={setArchiveOpen}
                            placement="bottom end"
                            spacing="xs"
                            width={280}
                        >
                            <ProjectUiProvider value={ui}>
                                <ProjectProvider value={project}>
                                    <PlaceTransportProvider value={cardTransport}>
                                        <ArchiveList
                                            chats={archivedChats}
                                            onClose={() => setArchiveOpen(false)}
                                            showContext
                                        />
                                    </PlaceTransportProvider>
                                </ProjectProvider>
                            </ProjectUiProvider>
                        </Popover>
                        <PopoverTrigger isOpen={menuOpen} onOpenChange={setMenuOpen}>
                            <RowActionButton
                                ref={actionsRef}
                                icon={<More />}
                                label={`Worktree actions: ${title}${status ? ` — ${status}` : ''}`}
                            />
                            <Popover placement="bottom end" spacing="xs">
                                <ProjectUiProvider value={ui}>
                                    <ProjectProvider value={project}>
                                        <PlaceTransportProvider value={cardTransport}>
                                            <WorktreeCardMenu card={card} onNewChat={newChat} onArchive={openArchive} />
                                        </PlaceTransportProvider>
                                    </ProjectProvider>
                                </ProjectUiProvider>
                            </Popover>
                        </PopoverTrigger>
                        <RowActionButton
                            icon={<NewChat />}
                            label={m.desktop_chat_new_in_worktree({ title })}
                            isDisabled={
                                card.missing ||
                                card.pending ||
                                card.workspace?.ready === false ||
                                card.daemonStatus === 'offline' ||
                                card.daemonStatus === 'revoked'
                            }
                            onPress={newChat}
                        />
                    </span>
                    {collapsed && activity && (
                        <span
                            className={styles.worktreeStatus}
                            role="img"
                            aria-label={
                                activity === 'asking'
                                    ? m.desktop_worktree_chats_waiting()
                                    : m.desktop_worktree_chats_working()
                            }
                        >
                            <StatusDot
                                className={styles.worktreeStatusDot}
                                tone={activity === 'asking' ? 'accent' : 'success'}
                            />
                        </span>
                    )}
                    {pullRequestStatus}
                </RowControls>
            }
        />
    );
}

/** Shared path menu with guarded worktree actions. */
function WorktreeCardMenu({
    card,
    onNewChat,
    onClose,
    onArchive,
}: {
    card: WorktreeCard;
    onNewChat: () => void;
    onArchive: () => void;
    onClose?: () => void;
}) {
    const root = useRootStore();
    const contextProject = useProjectState();
    const project = card.projectState ?? contextProject;
    const ui = useProjectUi();
    const contextTransport = usePlaceTransport({ projectId: project.id });
    const cardTransport = card.transport ?? contextTransport;
    const folderGit = useFolderGit(project.id, card.folder.id);
    const repair = useFolderRepair(card.folder, !!card.main && card.missing);
    // OpenWithMenu only offers in-app Files/Terminal when the target's workspace ID equals the current
    // place. A never-opened external tree has no record: the card key is only a nonmatching identity,
    // never a workspace ID sent to the daemon. A real draft row or recorded workspace can be opened here.
    const draft = ui.draftWorkspaceRow;
    const workspace = card.workspace ??
        (draft && draft.folderId === card.folder.id && samePath(draft.path, card.path) ? draft : undefined) ?? {
            id: card.actual?.workspaceId ?? card.key,
            folderId: card.folder.id,
            path: card.path,
            branch: card.branch,
            managed: card.actual?.managed ?? false,
            ready: !card.pending,
        };
    const git = { remoteUrl: folderGit?.remoteUrl, branch: card.branch, detached: card.branch === undefined };
    const openPlace = async (tab: 'files' | 'terminal') => {
        if (card.missing || card.pending || card.workspace?.ready === false) return;
        const navigation = ui.navigationVersion;
        const placeVersion = ui.beginSidePanelNavigation();
        const request = (placeRequests.get(root) ?? 0) + 1;
        placeRequests.set(root, request);
        const isCurrent = () =>
            placeRequests.get(root) === request &&
            ui.navigationVersion === navigation &&
            ui.sidePanelPlaceVersion === placeVersion &&
            root.selectedProject?.id === root.uiProjectIdFor(project.id);
        let selected = card.main ? undefined : card.workspace;
        if (!card.main && !selected) {
            const result = await cardTransport.command({
                type: 'workspace.open',
                projectId: project.id,
                folderId: card.folder.id,
                path: card.path,
            });
            if (!isCurrent()) return;
            if (!result.ok) {
                toast.error({ message: displayError(result.error) });
                return;
            }
            selected = (result.data as { workspace: ChatWorkspace }).workspace;
            if (selected?.id && typeof root.rememberWorkspaceDaemon === 'function') {
                root.rememberWorkspaceDaemon(selected.id, root.resolveDaemonId({ projectId: project.id }));
            }
        }
        if (
            !isCurrent() ||
            (!card.main &&
                (!selected?.ready || selected.folderId !== card.folder.id || !samePath(selected.path, card.path)))
        )
            return;
        const place = selected ? { folder: card.folder, workspace: selected } : { folder: card.folder };
        if (tab === 'files') {
            if (!(await openInFiles(root, project.id, place, '', { isCurrent })))
                toast.error({ message: m.desktop_conversation_couldn_t_open_this_path() });
        } else await openInTerminal(root, project.id, place, '', isCurrent);
    };
    return (
        <OpenWithMenu
            target={{
                projectId: project.id,
                folder: card.folder,
                path: card.path,
                relative: '',
                kind: 'directory',
                workspace: card.main ? undefined : workspace,
            }}
            missing={card.missing}
            repair={repair}
            notReady={card.pending || card.workspace?.ready === false}
            git={git}
            onNewChat={onNewChat}
            onOpenPlace={tab => void openPlace(tab)}
            onClose={onClose}
            onArchive={onArchive}
            extra={
                card.main
                    ? undefined
                    : worktreeMenuExtras({
                          root,
                          projectId: project.id,
                          folderId: card.folder.id,
                          path: card.path,
                          workspaceId: card.actual?.workspaceId ?? card.workspace?.id,
                          preview: card.actual,
                          previewLabel: card.branch,
                      })
            }
            aria-label={m.desktop_conversation_worktree_actions()}
        />
    );
}
