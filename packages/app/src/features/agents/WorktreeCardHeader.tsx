import { RowActionButton, RowControls } from '@clowdy/components/List';
import { Popover, useRowContextMenu } from '@clowdy/components/Popover';
import { Spinner } from '@clowdy/components/Spinner';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { EditPen, EyeOff, Folder, NewChat, Terminal, WorktreeFolder } from '@clowdy/icons/14';
import { mainFolder } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { PlaceTransportProvider, usePlaceTransport } from '../../daemon/usePlaceTransport';
import { StatusDot } from '../../shared';
import { ProjectProvider, ProjectUiProvider, useProjectState, useProjectUi, useRootStore } from '../../stores';
import { gitFactsOf, gitStatusComparison } from '../changes/gitFacts';
import { openInFiles } from '../files/openInFiles';
import { OpenWithMenu, useFolderGit, useFolderRepair } from '../openWith';
import { currentPlace, isSamePlace } from '../sidePanel/currentPlace';
import { spaceClones } from '../spaceFolders/spaceClones';
import { useFolderSetupState, useIsFolderGone } from '../spaceFolders/useFolderSetupState';
import { openInTerminal } from '../terminal/openInTerminal';
import { terminalsStoreOf, useBusyTerminalCount } from '../terminal/useTerminalsStore';
import { worktreeCache } from '../worktrees/worktreeCache';
import { worktreeMenuExtras } from '../worktrees/worktreeMenuExtras';
import styles from './AgentList.module.css';
import { ArchiveList } from './ArchiveButton';
import { BranchPullRequestBadge } from './BranchPullRequestBadge';
import { beginCheckoutPanelNavigation } from './checkoutPanelNavigation';
import { FolderCheckoutBadge } from './FolderCheckoutBadge';
import { GroupHeader } from './GroupHeader';
import { folderHiddenKeys } from './hiddenFoldersView';
import { openWorktreeWorkspace } from './openWorktreeWorkspace';
import { openRenameWorktree } from './RenameWorktreeDialog';
import { samePath, worktreeLabel } from './workspaceChoice';

import type { Chat, ChatId, ChatWorkspace } from '@clowdy/protocol';
import type { DragEvent, MouseEvent } from 'react';
import type { Transport } from '../../daemon/transport';
import type { ProjectState, ProjectUi, RootStore } from '../../stores';
import type { BranchPullRequestKey } from '../changes/branchPullRequests';
import type { Place } from '../sidePanel/currentPlace';
import type { ThreadsActivity } from './agentTree';
import type { WorktreeCard } from './worktreeCards';

/** Resolves a `WorktreeCard`'s daemon place, registering an unrecorded existing worktree when opened. */
async function resolveCardPlace(
    root: RootStore,
    ui: ProjectUi,
    project: ProjectState,
    card: WorktreeCard,
    cardTransport: Transport,
    isCurrent: () => boolean
): Promise<Place | undefined> {
    let selected: ChatWorkspace | undefined = card.main ? undefined : card.workspace;
    if (!card.main && !selected) {
        try {
            selected = await openWorktreeWorkspace(cardTransport, project.id, card.folder.id, card.path);
        } catch (error) {
            if (isCurrent())
                toast.error({
                    message: error instanceof Error ? error.message : m.desktop_conversation_couldn_t_open_this_path(),
                });
            return undefined;
        }
        if (!isCurrent()) return undefined;
        if (selected?.id) {
            root.rememberWorkspaceDaemon(selected.id, card.daemonId ?? root.resolveDaemonId({ projectId: project.id }));
        }
    }
    if (
        !isCurrent() ||
        (!card.main &&
            (!selected?.ready || selected.folderId !== card.folder.id || !samePath(selected.path, card.path)))
    )
        return undefined;

    return selected ? { folder: card.folder, workspace: selected } : { folder: card.folder };
}

export const WorktreeCardHeader = observer(function WorktreeCardHeader({
    card,
    branchKey,
    collapsed,
    activity,
    onToggle,
    onDragStart,
    id,
    visibleChatId,
    onNewChat,
    archivedChats,
    folderBoundary,
    isChatMoveTarget,
}: {
    card: WorktreeCard;
    branchKey?: BranchPullRequestKey;
    collapsed: boolean;
    activity?: ThreadsActivity;
    onToggle: () => void;
    onDragStart?: (event: DragEvent<HTMLElement>) => void;
    id?: string;
    visibleChatId?: ChatId;
    onNewChat?: () => void;
    archivedChats: (Chat & { archivedAt: number })[];
    folderBoundary?: boolean;
    isChatMoveTarget?: boolean;
}) {
    const root = useRootStore();
    const contextProject = useProjectState();
    const project = card.projectState ?? contextProject;
    const ui = useProjectUi();
    const contextTransport = usePlaceTransport({ projectId: project.id });
    const cardTransport = card.transport ?? contextTransport;
    const ownFolderId = card.main ? card.folder.id : undefined;
    const setupState = useFolderSetupState(cardTransport, project.id, ownFolderId);
    const isCloning =
        ownFolderId !== undefined && (spaceClones.isRunning(project.id, ownFolderId) || Boolean(setupState?.cloning));
    const needsSetup = Boolean(setupState || (ownFolderId && card.missing && !project.project.personal));
    const [archiveOpen, setArchiveOpen] = useState(false);
    const [aheadMenuOpen, setAheadMenuOpen] = useState(false);
    const rowRef = useRef<HTMLDivElement>(null);
    const contextMenu = useRowContextMenu({ rowSelector: '[role="row"][data-key]' });
    const secondaryReady = root.secondaryDataReady;
    const draft = ui.draftWorkspaceRow;
    const workspaceId = card.main
        ? undefined
        : (card.workspace?.id ??
          card.actual?.workspaceId ??
          (draft && draft.folderId === card.folder.id && samePath(draft.path, card.path) ? draft.id : undefined));
    const gitFacts = gitFactsOf(cardTransport);
    const facts =
        !card.main && workspaceId !== undefined
            ? gitFacts.of({ projectId: project.id, folderId: card.folder.id, workspaceId })
            : undefined;
    useEffect(
        () =>
            !card.main && workspaceId !== undefined
                ? gitFacts.observeStatus({ projectId: project.id, folderId: card.folder.id, workspaceId })
                : undefined,
        [gitFacts, card.main, project.id, card.folder.id, workspaceId]
    );
    const useFactsStatus = Boolean(
        !card.missing && facts?.status.settled && facts.statusSeq > worktreeCache(cardTransport).projectSeq(project.id)
    );
    const liveStatus = useFactsStatus ? facts?.status.value : undefined;
    const liveComparison = liveStatus !== undefined ? gitStatusComparison(liveStatus) : undefined;
    const liveCardBranch = liveStatus?.isRepository
        ? liveStatus.head.kind === 'detached'
            ? undefined
            : liveStatus.head.name
        : card.branch;
    const liveCardHead = liveStatus?.isRepository
        ? liveStatus.head.kind === 'unborn'
            ? undefined
            : liveStatus.head.commit.slice(0, 7)
        : card.head;
    const currentWorktree = card.missing
        ? undefined
        : liveComparison !== undefined
          ? (liveComparison ?? undefined)
          : card.actual;
    const currentBranchKey =
        branchKey && liveComparison !== undefined
            ? liveComparison?.branch
                ? { ...branchKey, branch: liveComparison.branch }
                : undefined
            : branchKey;
    const cardAvailable =
        !card.missing &&
        !card.pending &&
        card.workspace?.ready !== false &&
        card.daemonStatus !== 'offline' &&
        card.daemonStatus !== 'revoked';
    const daemonConnected = card.daemonStatus === undefined || card.daemonStatus === 'connected';
    const daemonId = card.daemonId ?? root.resolveDaemonId({ projectId: project.id });
    const busyTerminalCount = useBusyTerminalCount(
        cardTransport,
        project.id,
        card.folder.id,
        workspaceId,
        secondaryReady && cardAvailable && daemonConnected && (card.main || workspaceId !== undefined)
    );
    const openBusyTerminal = async () => {
        if (!cardAvailable || !daemonConnected) return;
        const isCurrent = beginCheckoutPanelNavigation(root, ui, project.id);
        const place = await resolveCardPlace(root, ui, project, card, cardTransport, isCurrent);
        if (!place || !isCurrent()) return;
        const terminals = terminalsStoreOf(cardTransport);
        const busy = terminals
            .sessionsOf(project.id, card.folder.id, place.workspace?.id)
            .find(session => session.isBusy);
        if (busy) terminals.select(busy);
        // A sub-agent or a fallback chat may be visible while the panel still follows the remembered chat.
        if (
            root.activePlaceBinding(ui.projectId)?.daemonId !== daemonId ||
            (visibleChatId !== undefined && visibleChatId !== ui.chatId) ||
            !isSamePlace(currentPlace(project, ui), place)
        ) {
            ui.openCheckout({ ...place, daemonId, title: card.main ? card.folderName : worktreeLabel(card) });
        } else {
            ui.setSidePanelPlace(null);
        }
        ui.openSidePanelTab('terminal');
    };
    const openArchive = () => {
        contextMenu.close();
        setArchiveOpen(true);
    };
    const newChat =
        onNewChat ??
        (() =>
            ui.openDraft(
                [],
                card.folder.id === mainFolder(project.project).id ? null : card.folder.id,
                card.main ? null : { mode: 'existing', path: card.path },
                null,
                card.daemonId
            ));
    const branch = card.main
        ? undefined
        : (card.pending || card.missing) && !liveCardBranch && !liveCardHead
          ? m.desktop_conversation_worktree()
          : worktreeLabel({ branch: liveCardBranch, head: liveCardHead });
    const nameScope = root.worktreeNamesScope(project.id, daemonId);
    const nameKeys = [card.key, ...(card.orderAliases ?? [])];
    const names = root.ui.worktreeNames;
    const savedName = card.main ? undefined : names.find(nameScope, nameKeys);
    useEffect(() => {
        if (!card.main && nameKeys.length > 1) void names.save(nameScope, nameKeys)?.catch(() => undefined);
    });
    const name = savedName?.name ?? branch;
    const title = name ? `${card.folderName}, ${name}` : card.folderName;
    const rename = branch
        ? () =>
              openRenameWorktree({
                  name: savedName?.name ?? '',
                  placeholder: branch,
                  onSave: name => names.save(nameScope, nameKeys, name),
              })
        : undefined;
    const openContextMenu = (event: MouseEvent) => {
        if (!event.currentTarget.contains(event.target as Node)) return;
        event.stopPropagation();
        contextMenu.areaProps.onContextMenu(event);
    };
    const aheadMenu =
        cardAvailable && daemonConnected && !card.missing
            ? {
                  projectId: project.id,
                  folder: card.folder,
                  transport: cardTransport,
                  main: card.main,
                  workspace: card.main
                      ? undefined
                      : (card.workspace ??
                        (card.actual?.workspaceId
                            ? {
                                  id: card.actual.workspaceId,
                                  folderId: card.folder.id,
                                  path: card.path,
                                  branch: liveCardBranch,
                                  managed: card.actual.managed,
                                  ready: true,
                              }
                            : undefined)),
                  worktreePath: card.main ? undefined : card.path,
                  checkoutBranch: card.group?.worktrees.find(tree => tree.main)?.branch,
                  onOpenChange: setAheadMenuOpen,
              }
            : undefined;
    return (
        <GroupHeader
            ref={rowRef}
            id={id ?? card.key}
            text={
                isCloning
                    ? m.desktop_space_folders_open_cloning({ name: title })
                    : needsSetup
                      ? m.desktop_space_folders_open_setup({ name: title })
                      : title
            }
            collapsed={collapsed}
            onToggle={onToggle}
            icon={
                isCloning ? (
                    <Spinner size="xxs" aria-hidden="true" />
                ) : card.main ? (
                    <Folder aria-hidden="true" />
                ) : (
                    <WorktreeFolder aria-hidden="true" />
                )
            }
            name={
                <span
                    className={styles.worktreeTitle}
                    draggable={!!onDragStart && !card.main}
                    onDragStart={card.main ? undefined : onDragStart}
                >
                    <span className={`${styles.title} ${styles.worktreeFolder}`}>{card.folderName}</span>
                    {name && (
                        <>
                            <span className={styles.worktreeDivider} aria-hidden="true" />
                            <span className={`${styles.title} ${styles.worktreeBranch}`}>{name}</span>
                        </>
                    )}
                </span>
            }
            data-folder-boundary={folderBoundary || undefined}
            data-chat-move-place={id ?? card.key}
            data-chat-move-target={isChatMoveTarget || undefined}
            data-collapsed={collapsed || undefined}
            className={styles.worktreeHeader}
            data-missing={card.missing || undefined}
            data-setup={needsSetup || isCloning || undefined}
            data-pending={card.pending || undefined}
            data-open={contextMenu.isOpen || archiveOpen || aheadMenuOpen || undefined}
            onContextMenu={openContextMenu}
            render={props => <div {...props} onKeyDownCapture={contextMenu.areaProps.onKeyDown} />}
            endAffix={
                <RowControls className={styles.worktreeActions} onContextMenu={openContextMenu}>
                    {(contextMenu.isOpen || archiveOpen) && (
                        <ProjectUiProvider value={ui}>
                            <ProjectProvider value={project}>
                                <PlaceTransportProvider value={cardTransport}>
                                    {contextMenu.isOpen && (
                                        <Popover {...contextMenu.popoverProps} placement="bottom start" spacing="xs">
                                            <WorktreeCardMenu
                                                card={card}
                                                onClose={contextMenu.close}
                                                onNewChat={newChat}
                                                onArchive={openArchive}
                                                onRename={rename}
                                            />
                                        </Popover>
                                    )}
                                    {archiveOpen && (
                                        <Popover
                                            triggerRef={rowRef}
                                            isOpen={archiveOpen}
                                            onOpenChange={setArchiveOpen}
                                            placement="bottom end"
                                            spacing="xs"
                                            width={280}
                                        >
                                            <ArchiveList
                                                chats={archivedChats}
                                                onClose={() => setArchiveOpen(false)}
                                                showContext
                                            />
                                        </Popover>
                                    )}
                                </PlaceTransportProvider>
                            </ProjectProvider>
                        </ProjectUiProvider>
                    )}
                    {/* A phone has the room for the name: the page of the folder, a press on the row away, starts a chat. */}
                    {!root.ui.compact && (
                        <RowActionButton
                            className={styles.worktreeNewChat}
                            icon={<NewChat />}
                            label={m.desktop_chat_new_in_worktree({ title })}
                            isDisabled={!cardAvailable}
                            onPress={newChat}
                        />
                    )}
                    {busyTerminalCount > 0 && root.ui.hasPanelTab('terminal') && (
                        <RowActionButton
                            className={styles.worktreeTerminal}
                            icon={
                                <span className={styles.worktreeTerminalIcon}>
                                    <Terminal size={12} aria-hidden="true" />
                                    <StatusDot className={styles.worktreeTerminalDot} size="xs" tone="success" />
                                </span>
                            }
                            label={`${m.desktop_terminal_running_commands({ count: busyTerminalCount })}\n${m.desktop_connections_open_in_terminal()}`}
                            tooltip={
                                <>
                                    {m.desktop_terminal_running_commands({ count: busyTerminalCount })}
                                    <br />
                                    {m.desktop_connections_open_in_terminal()}
                                </>
                            }
                            onPress={() => void openBusyTerminal()}
                        />
                    )}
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
                    <PlaceTransportProvider value={cardTransport}>
                        {card.main && cardAvailable && daemonConnected ? (
                            <FolderCheckoutBadge
                                key={JSON.stringify([card.daemonId, project.id, card.folder.id, card.folder.path])}
                                branchKey={branchKey}
                                className={styles.pullRequests}
                                projectId={project.id}
                                folder={card.folder}
                                transport={cardTransport}
                                statusReadsEnabled={secondaryReady}
                                worktree={card.actual}
                                aheadMenu={aheadMenu}
                            />
                        ) : (
                            <BranchPullRequestBadge
                                branchKey={currentBranchKey}
                                className={styles.pullRequests}
                                visible
                                crossWorktree={false}
                                worktree={currentWorktree}
                                aheadMenu={aheadMenu}
                                worktreeFacts={aheadMenu ? facts : undefined}
                            />
                        )}
                    </PlaceTransportProvider>
                </RowControls>
            }
        />
    );
});

/** Shared path menu with guarded worktree actions. */
function WorktreeCardMenu({
    card,
    onNewChat,
    onClose,
    onArchive,
    onRename,
}: {
    card: WorktreeCard;
    onNewChat: () => void;
    onArchive: () => void;
    onClose: () => void;
    onRename?: () => void;
}) {
    const root = useRootStore();
    const contextProject = useProjectState();
    const project = card.projectState ?? contextProject;
    const ui = useProjectUi();
    const contextTransport = usePlaceTransport({ projectId: project.id });
    const cardTransport = card.transport ?? contextTransport;
    const folderGit = useFolderGit(project.id, card.folder.id);
    const isFolderGone = useIsFolderGone(cardTransport, project.id, card.folder.id);
    const isGone = card.missing || (!!card.main && isFolderGone);
    const repair = useFolderRepair(card.folder, !!card.main && isGone);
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
    const extra = card.main
        ? []
        : worktreeMenuExtras({
              root,
              projectId: project.id,
              folderId: card.folder.id,
              path: card.path,
              workspaceId: card.actual?.workspaceId ?? card.workspace?.id,
              preview: card.actual,
              previewLabel: card.branch,
          });
    if (onRename) {
        extra.unshift({ id: 'rename-worktree', label: m.common_rename(), icon: <EditPen />, run: onRename });
    }
    if (card.main && !project.project.personal) {
        const spaceProjectId = ui.projectId ?? project.id;
        const daemonId = card.daemonId ?? root.daemons.primaryId;
        const deviceName = card.machineName ?? root.daemonLabel(daemonId);
        const folderKeys = folderHiddenKeys(contextProject, project.project.folders, card.folder.id);
        extra.push({
            id: 'hide-folder',
            label: m.desktop_space_folder_hide(),
            icon: <EyeOff aria-hidden="true" />,
            run: () => {
                root.setFolderHidden(spaceProjectId, daemonId, folderKeys, true);
                toast.info({
                    message: m.desktop_space_folder_hidden_notice({ name: card.folderName, device: deviceName }),
                    action: {
                        label: m.desktop_conversation_undo(),
                        onPress: () => root.setFolderHidden(spaceProjectId, daemonId, folderKeys, false),
                    },
                });
            },
        });
    }
    const openPlace = async (tab: 'files' | 'terminal') => {
        if (isGone || card.pending || card.workspace?.ready === false) return;
        const isCurrent = beginCheckoutPanelNavigation(root, ui, project.id);
        const place = await resolveCardPlace(root, ui, project, card, cardTransport, isCurrent);
        if (!place) return;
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
            missing={isGone}
            repair={repair}
            notReady={card.pending || card.workspace?.ready === false}
            git={git}
            onNewChat={onNewChat}
            onOpenPlace={tab => void openPlace(tab)}
            onClose={onClose}
            onArchive={onArchive}
            extra={extra}
            aria-label={m.desktop_conversation_worktree_actions()}
        />
    );
}
