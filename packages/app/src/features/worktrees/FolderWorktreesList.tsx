import { Alert, AlertAction, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { For } from '@clowdy/components/For';
import { ModalContext } from '@clowdy/components/Modal';
import { PanelEmptyState } from '@clowdy/components/Panel';
import * as m from '@clowdy/i18n/messages';
import { ArrowLeft, AttentionCircle, Broom } from '@clowdy/icons/14';
import { mainFolder } from '@clowdy/protocol';
import { reaction, runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { use, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { useRootStore } from '../../stores';
import { worktreeKey } from '../agents/worktreeCards';
import { openChat } from '../chats/archiveChat';
import { refreshFolderGit } from '../openWith';
import { openFolderSettings } from '../settings/projects/FolderWorkspaceDialog';
import { openCreateWorktree } from './CreateWorktreeDialog';
import { canRemove, confirmTidyWorktrees, eligible, keyOf, onTidyFinished } from './confirmTidyWorktrees';
import styles from './ManageWorktrees.module.css';
import { openRemoveWorktree } from './RemoveWorktreeDialog';
import { type ProjectWorktrees, useProjectWorktrees } from './useProjectWorktrees';
import { WorktreeGroup, type WorktreeRowActions } from './WorktreeRow';
import { WorktreesSkeleton } from './WorktreesSkeleton';
import { orderWorktreeRows, repositoryGroups } from './worktreeView';

import type { FolderId, FolderWorktrees, Project, WorktreeInfo } from '@clowdy/protocol';

export const FolderWorktreesList = observer(function FolderWorktreesList({
    project,
    daemonId: resolvedDaemonId,
    targetFolderId,
    headerTarget,
    footerTarget,
}: {
    project: Project;
    /** The device whose checkouts are listed. */
    daemonId: string;
    targetFolderId?: FolderId;
    headerTarget: HTMLElement | null;
    footerTarget: HTMLElement | null;
}) {
    const projectId = project.id;
    const [tidy, setTidy] = useState(false);
    const [selected, setSelected] = useState<ReadonlySet<string>>();
    const footer = useRef<HTMLDivElement>(null);
    const footerFocused = useRef(false);
    const root = useRootStore();
    const modal = use(ModalContext)?.modal;
    const read = useProjectWorktrees(projectId, true, resolvedDaemonId);
    const [cleanupRead, setCleanupRead] = useState<ProjectWorktrees>();
    // Hold the preview the person selected from. A background refresh must not replace a selected checkout.
    const { folders } = cleanupRead ?? read;
    const snapshot = cleanupRead?.snapshot;
    const { failed, refreshing, reload } = read;
    const listedFolders = read.folders;
    useEffect(() => {
        const ids = new Set(
            listedFolders?.flatMap(folder => folder.worktrees.flatMap(row => row.chats.map(chat => chat.id)))
        );
        if (ids.size === 0) return;
        // Archive actions can restore or delete a linked chat without changing Git or window focus.
        return reaction(
            () => {
                const state = root.projectState(projectId);
                if (state?.status !== 'ready') return undefined;
                return Array.from(ids, id => {
                    const chat = state.chats.get(id);
                    return chat ? (chat.archivedAt !== undefined ? 'archived' : 'active') : 'deleted';
                }).join(',');
            },
            (current, previous) => {
                if (current && previous) void reload();
            }
        );
    }, [listedFolders, projectId, reload, root]);
    const exitTidy = () => {
        footerFocused.current = false;
        setTidy(false);
        setCleanupRead(undefined);
        setSelected(undefined);
    };
    useEffect(
        () =>
            onTidyFinished((owner, id) => {
                if (owner !== root || id !== projectId) return;
                exitTidy();
            }),
        [root, projectId]
    );
    useEffect(() => {
        if (tidy && !cleanupRead && read.folders && read.snapshot && !read.failed && !read.refreshing)
            setCleanupRead(read);
    }, [tidy, cleanupRead, read]);
    const worktreeOrder = root.projectUi(projectId).worktreeOrder;
    const projectState = root.projectState(projectId);
    const aliasesByWorkspaceId = new Map<string, string[]>();
    if (projectState?.status === 'ready') {
        for (const chat of projectState.chats.values()) {
            const workspace = chat.workspace;
            if (!workspace) continue;
            const key = worktreeKey(workspace.folderId, workspace.path);
            const list = aliasesByWorkspaceId.get(workspace.id);
            if (list) list.push(key);
            else aliasesByWorkspaceId.set(workspace.id, [key]);
        }
    }
    const groups =
        folders &&
        repositoryGroups(folders, project.folders).map(({ group, folder }) => ({
            folder,
            group: {
                ...group,
                worktrees: orderWorktreeRows(group.folderId, group.worktrees, worktreeOrder, aliasesByWorkspaceId),
            },
        }));

    const defaults =
        groups && snapshot
            ? new Set(
                  groups.flatMap(({ group }) =>
                      group.worktrees
                          .filter(row => eligible(row, group.folderId, snapshot))
                          .map(row => keyOf(group.folderId, row.path))
                  )
              )
            : new Set<string>();
    const selection = selected ?? defaults;
    const choices = (groups ?? []).flatMap(({ group }) =>
        group.worktrees
            .filter(row => canRemove(row) && selection.has(keyOf(group.folderId, row.path)))
            .map(row => ({
                folderId: group.folderId,
                row,
                safe: !!snapshot && eligible(row, group.folderId, snapshot),
            }))
    );
    let cleanupDisabledReason: string | undefined;
    if (tidy) {
        if (refreshing) cleanupDisabledReason = m.desktop_workspace_tidy_checking();
        else if (failed) cleanupDisabledReason = m.desktop_workspace_tidy_check_failed();
        else if (!cleanupRead) cleanupDisabledReason = m.desktop_workspace_tidy_checking();
        else if (choices.length === 0) {
            cleanupDisabledReason = groups?.some(({ group }) => group.worktrees.some(canRemove))
                ? m.desktop_workspace_tidy_select_worktrees()
                : m.desktop_workspace_tidy_no_removable_worktrees();
        }
    }
    useLayoutEffect(() => {
        if (footerFocused.current && document.activeElement === document.body) {
            // Button swaps its focusable tooltip trigger and native button when availability changes.
            footer.current?.querySelector<HTMLElement>('[role="button"], button')?.focus();
        }
    }, [cleanupDisabledReason]);

    const leaveSettings = () => {
        // The destination chat takes focus, so Settings must not restore focus to its trigger after closing.
        void modal?.cancel({ restoreFocus: false });
        runInAction(() => {
            root.selectProject(root.uiProjectIdFor(projectId));
            root.ui.closeSettings();
        });
    };

    // Individual worktree changes invalidate any selection made from the frozen cleanup preview.
    const reloadAfterIndividualAction = async () => {
        await reload();
        exitTidy();
    };

    const actions: WorktreeRowActions = {
        onNewChat: (folder, worktree) => {
            leaveSettings();
            if (!worktree.main) refreshFolderGit(projectId, folder.id);
            const draftDaemon = resolvedDaemonId;
            // The main folder's chat has no folder of its own: it follows the main folder, as the sidebar's New chat does. The folder's own checkout is no worktree to choose.
            root.projectUi(projectId).openDraft(
                [],
                folder.id === mainFolder(project).id ? null : folder.id,
                worktree.main ? null : { mode: 'existing', path: worktree.path },
                null,
                draftDaemon
            );
        },
        onOpenChat: chatId => {
            leaveSettings();

            const state = root.projectState(projectId);

            if (state) void openChat(root, state, root.projectUi(projectId), chatId);
            else root.projectUi(projectId).openChat(chatId);
        },
        onRemove: (group: FolderWorktrees, worktree: WorktreeInfo) =>
            void openRemoveWorktree({
                root,
                projectId,
                daemonId: resolvedDaemonId,
                folderId: group.folderId,
                path: worktree.path,
                preview: worktree,
                reload: reloadAfterIndividualAction,
            }),
    };

    return (
        <PlaceTransportProvider value={root.transportFor({ projectId, daemonId: resolvedDaemonId })}>
            <div className={styles.groups}>
                {failed && (
                    <Alert color={groups ? 'warning' : 'danger'} role={groups ? 'status' : 'alert'}>
                        <AlertIcon>
                            <AttentionCircle />
                        </AlertIcon>
                        <AlertDescription>
                            {groups
                                ? m.desktop_workspace_couldn_t_refresh_the_list()
                                : m.desktop_workspace_couldn_t_load_the_worktrees()}
                        </AlertDescription>
                        <AlertAction>
                            <Button size="xs" onPress={() => void reload()}>
                                {m.desktop_try_again()}
                            </Button>
                        </AlertAction>
                    </Alert>
                )}

                <div className={styles.groups}>
                    {groups === undefined && !failed && <WorktreesSkeleton />}
                    {groups && groups.length === 0 && (
                        <PanelEmptyState fill={false} label={m.desktop_workspace_no_git_repositories_in_this_space()} />
                    )}
                    <For each={groups ?? []}>
                        {({ group, folder }) => (
                            <WorktreeGroup
                                key={group.folderId}
                                projectId={projectId}
                                group={group}
                                folder={folder}
                                onCreate={
                                    tidy
                                        ? undefined
                                        : () =>
                                              openCreateWorktree({
                                                  root,
                                                  projectId,
                                                  daemonId: resolvedDaemonId,
                                                  folderId: group.folderId,
                                                  reload: reloadAfterIndividualAction,
                                              })
                                }
                                scrollToFolder={targetFolderId === group.folderId}
                                onSetup={
                                    project.personal || tidy
                                        ? undefined
                                        : () =>
                                              openFolderSettings({
                                                  root,
                                                  transport: root.daemons.transportOf(resolvedDaemonId),
                                                  projectId,
                                                  folderId: folder.id,
                                                  name: group.name,
                                                  section: 'worktree',
                                              })
                                }
                                selection={
                                    cleanupRead
                                        ? {
                                              isSelected: row => selection.has(keyOf(group.folderId, row.path)),
                                              onChange: (row, checked) => {
                                                  const next = new Set(selection);
                                                  const key = keyOf(group.folderId, row.path);
                                                  if (checked) next.add(key);
                                                  else next.delete(key);
                                                  setSelected(next);
                                              },
                                          }
                                        : undefined
                                }
                                {...actions}
                            />
                        )}
                    </For>
                </div>
            </div>
            {headerTarget &&
                createPortal(
                    <Button color="contrast" size="sm" onPress={() => (tidy ? exitTidy() : setTidy(true))}>
                        {tidy ? <ArrowLeft aria-hidden="true" /> : <Broom aria-hidden="true" />}
                        {tidy ? m.desktop_workspace_exit_tidy_up() : m.desktop_workspace_tidy_up()}
                    </Button>,
                    headerTarget
                )}
            {tidy &&
                footerTarget &&
                createPortal(
                    <div
                        ref={footer}
                        className={styles.footer}
                        onFocusCapture={() => {
                            footerFocused.current = true;
                        }}
                        onBlurCapture={() => {
                            footerFocused.current = false;
                        }}
                    >
                        <Button
                            color="danger"
                            fullWidth
                            isDisabled={cleanupDisabledReason !== undefined}
                            disabledReason={cleanupDisabledReason}
                            onPress={() => {
                                if (!snapshot || cleanupDisabledReason) return;
                                confirmTidyWorktrees({
                                    root,
                                    project,
                                    projectId,
                                    daemonId: resolvedDaemonId,
                                    choices,
                                    snapshot,
                                    onStart: exitTidy,
                                });
                            }}
                        >
                            {`${m.desktop_workspace_remove_worktree_count({ count: choices.length })}…`}
                        </Button>
                    </div>,
                    footerTarget
                )}
        </PlaceTransportProvider>
    );
});
