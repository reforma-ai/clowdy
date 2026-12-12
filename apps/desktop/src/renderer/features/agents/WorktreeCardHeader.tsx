import { Chip } from '@clowdy/components/Chip';
import { RowActionButton, RowControls } from '@clowdy/components/List';
import { Popover, PopoverTrigger, useContextMenu } from '@clowdy/components/Popover';
import { toast } from '@clowdy/components/Toast';
import { Archive, Folder, More, NewChat, Version, WorktreeFolder } from '@clowdy/icons/14';
import { mainFolder } from '@clowdy/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';

import { PlaceTransportProvider, usePlaceTransport } from '../../daemon/usePlaceTransport';
import { StatusDot } from '../../shared';
import { ProjectProvider, ProjectUiProvider, useProjectState, useProjectUi, useRootStore } from '../../stores';
import { BranchPicker } from '../changes/BranchPicker';
import { gitFactsOf } from '../changes/gitFacts';
import { openInFiles } from '../files/openInFiles';
import { OpenWithMenu, useFolderGit, useFolderRepair } from '../openWith';
import { openFolderWorkspace } from '../settings/projects/FolderWorkspaceDialog';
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

let previewGeneration = 0;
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
    const [switchWorkspace, setSwitchWorkspace] = useState<ChatWorkspace | null>();
    const request = useRef(0);
    const openingPicker = useRef(false);
    const beginPreview = useCallback(() => {
        const current = ++previewGeneration;
        return () => current === previewGeneration;
    }, []);
    const closePicker = useCallback(() => {
        request.current++;
        setMenuOpen(false);
        setSwitchWorkspace(undefined);
    }, []);
    useEffect(
        () => () => {
            request.current++;
            previewGeneration++;
        },
        [card.path, card.folder.id, project.id]
    );
    const root = useRootStore();
    const switchBranch = async (fromContext = false) => {
        if (card.missing || card.pending || card.workspace?.ready === false) return;
        openingPicker.current = !fromContext;
        if (card.main) {
            setSwitchWorkspace(null);
            return;
        }
        const current = ++request.current;
        const result = await cardTransport.command({
            type: 'workspace.open',
            projectId: project.id,
            folderId: card.folder.id,
            path: card.path,
        });
        if (current !== request.current) return;
        if (!result.ok) {
            toast.error({ message: result.error.message });
            return;
        }
        const { workspace } = result.data as { workspace: ChatWorkspace };
        if (workspace?.id && typeof root.rememberWorkspaceDaemon === 'function') {
            root.rememberWorkspaceDaemon(workspace.id, root.resolveDaemonId({ projectId: project.id }));
        }
        if (!workspace?.ready) {
            toast.error({ message: 'Worktree not prepared yet' });
            return;
        }
        setSwitchWorkspace(workspace);
    };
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
          ? 'Worktree'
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
                        ? (card.daemonError ?? 'Workspace access was revoked')
                        : card.daemonStatus === 'offline'
                          ? (card.daemonError ?? 'This machine is offline')
                          : `Runs on ${card.machineName}`
                }
                data-machine-badge={card.daemonId}
            >
                {card.machineName}
            </Chip>
        ) : null;
    const status = card.pending ? 'Worktree not prepared yet' : card.missing ? 'Worktree no longer exists' : undefined;
    const openContextMenu = (event: MouseEvent) => {
        event.stopPropagation();
        openingPicker.current = false;
        previewGeneration++;
        closePicker();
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
                                            onSwitch={() => {
                                                setMenuOpen(true);
                                                void switchBranch(true);
                                            }}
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
                        <PopoverTrigger
                            isOpen={menuOpen}
                            onOpenChange={open => {
                                if (open) {
                                    previewGeneration++;
                                    setMenuOpen(true);
                                } else if (openingPicker.current) {
                                    openingPicker.current = false;
                                } else closePicker();
                            }}
                        >
                            <RowActionButton
                                ref={actionsRef}
                                icon={<More />}
                                label={`Worktree actions: ${title}${status ? ` — ${status}` : ''}`}
                            />
                            <Popover
                                placement="bottom end"
                                spacing="xs"
                                width={switchWorkspace !== undefined ? 288 : undefined}
                                shouldCloseOnInteractOutside={element => !element.closest('[data-branch-context-menu]')}
                            >
                                <ProjectUiProvider value={ui}>
                                    <ProjectProvider value={project}>
                                        <PlaceTransportProvider value={cardTransport}>
                                            {switchWorkspace !== undefined ? (
                                                <WorktreeBranchPicker
                                                    projectId={project.id}
                                                    folderId={card.folder.id}
                                                    workspace={switchWorkspace ?? undefined}
                                                    label={title}
                                                    onClose={closePicker}
                                                    beginPreview={beginPreview}
                                                />
                                            ) : (
                                                <WorktreeCardMenu
                                                    card={card}
                                                    onNewChat={newChat}
                                                    onArchive={openArchive}
                                                    onSwitch={() => void switchBranch()}
                                                />
                                            )}
                                        </PlaceTransportProvider>
                                    </ProjectProvider>
                                </ProjectUiProvider>
                            </Popover>
                        </PopoverTrigger>
                        <RowActionButton
                            icon={<NewChat />}
                            label={`New chat in ${title}`}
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
                            aria-label={activity === 'asking' ? 'Chats waiting for you' : 'Chats working'}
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
    onSwitch,
    onClose,
    onArchive,
}: {
    card: WorktreeCard;
    onNewChat: () => void;
    onSwitch: () => void;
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
                toast.error({ message: result.error.message });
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
            if (!(await openInFiles(root, project.id, place, '', isCurrent)))
                toast.error({ message: 'Couldn’t open this path' });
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
            onManageWorktrees={
                card.main && !card.missing && !card.pending && !project.project.personal
                    ? () =>
                          openFolderWorkspace({
                              root,
                              projectId: project.id,
                              folderId: card.folder.id,
                              name: card.folderName,
                          })
                    : undefined
            }
            extra={[
                { id: 'archive', label: 'Archived chats', icon: <Archive aria-hidden="true" />, run: onArchive },
                ...(!card.missing &&
                !card.pending &&
                card.workspace?.ready !== false &&
                (card.main ? !!(folderGit?.branch || folderGit?.detached) : true)
                    ? [
                          {
                              id: 'switch-branch',
                              label: 'Switch branch',
                              icon: <Version aria-hidden="true" />,
                              run: onSwitch,
                          },
                      ]
                    : []),
                ...(!card.main
                    ? worktreeMenuExtras({
                          root,
                          projectId: project.id,
                          folderId: card.folder.id,
                          path: card.path,
                          workspaceId: card.actual?.workspaceId ?? card.workspace?.id,
                          preview: card.actual,
                          previewLabel: card.branch,
                      })
                    : []),
            ]}
            aria-label="Worktree actions"
        />
    );
}

function WorktreeBranchPicker({
    projectId,
    workspace,
    folderId,
    label,
    onClose,
    beginPreview,
}: {
    projectId: string;
    workspace?: ChatWorkspace;
    folderId: string;
    label: string;
    onClose: () => void;
    beginPreview: () => () => boolean;
}) {
    const transport = usePlaceTransport({ projectId });
    const store = gitFactsOf(transport);
    const key = { projectId, folderId, workspaceId: workspace?.id };
    const facts = store.of(key);
    useEffect(() => store.observe(key), [store, projectId, folderId, workspace?.id]);
    return <BranchPicker facts={facts} label={label} embeddedClose={onClose} beginPreview={beginPreview} />;
}
