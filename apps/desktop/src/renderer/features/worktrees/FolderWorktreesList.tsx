import { Alert, AlertAction, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { For } from '@clowdy/components/For';
import { ModalContext } from '@clowdy/components/Modal';
import { PanelEmptyState } from '@clowdy/components/Panel';
import * as m from '@clowdy/i18n/messages';
import { ArrowLeft, AttentionCircle, Broom } from '@clowdy/icons/14';
import { mainFolder } from '@clowdy/protocol';
import { reaction, runInAction } from 'mobx';
import { use, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';

import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { useRootStore } from '../../stores';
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
import { repositoryGroups } from './worktreeView';

import type { FolderId, FolderWorktrees, Project, WorktreeInfo } from '@clowdy/protocol';

export function FolderWorktreesList({
    project,
    targetFolderId,
    headerTarget,
    footerTarget,
}: {
    project: Project;
    targetFolderId?: FolderId;
    headerTarget: HTMLElement | null;
    footerTarget: HTMLElement | null;
}) {
    const projectId = project.id;
    const [tidy, setTidy] = useState(false);
    const [selected, setSelected] = useState<ReadonlySet<string>>();
    const root = useRootStore();
    const modal = use(ModalContext)?.modal;
    const resolvedDaemonId = root.resolveDaemonId({ projectId });
    const read = useProjectWorktrees(projectId, true, resolvedDaemonId);
    const [cleanupRead, setCleanupRead] = useState<ProjectWorktrees>();
    // Hold the preview the person selected from. A background refresh must not replace a selected checkout.
    const { folders, snapshot, failed } = cleanupRead ?? read;
    const { reload } = read;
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
    useEffect(
        () =>
            onTidyFinished((owner, id) => {
                if (owner !== root || id !== projectId) return;
                setTidy(false);
                setCleanupRead(undefined);
                setSelected(undefined);
            }),
        [root, projectId]
    );
    useEffect(() => {
        if (tidy && !cleanupRead && read.folders && read.snapshot && !read.failed && !read.refreshing)
            setCleanupRead(read);
    }, [tidy, cleanupRead, read]);
    const groups = useMemo(() => folders && repositoryGroups(folders, project.folders), [folders, project.folders]);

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
        setTidy(false);
        setCleanupRead(undefined);
        setSelected(undefined);
    };

    const actions: WorktreeRowActions = {
        onNewChat: (folder, worktree) => {
            leaveSettings();
            if (!worktree.main) refreshFolderGit(projectId, folder.id);
            const draftDaemon = resolvedDaemonId === root.daemons.primaryId ? null : resolvedDaemonId;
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
                                                  projectId,
                                                  folderId: folder.id,
                                                  name: group.name,
                                                  section: 'worktree',
                                              })
                                }
                                selection={
                                    tidy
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
                    <Button
                        color="contrast"
                        size="sm"
                        isDisabled={!tidy && (!groups || !snapshot || failed || read.refreshing)}
                        onPress={() => {
                            if (tidy) {
                                setTidy(false);
                                setCleanupRead(undefined);
                                setSelected(undefined);
                            } else {
                                setCleanupRead(read);
                                setSelected(defaults);
                                setTidy(true);
                            }
                        }}
                    >
                        {tidy ? <ArrowLeft aria-hidden="true" /> : <Broom aria-hidden="true" />}
                        {tidy ? m.desktop_workspace_exit_tidy_up() : m.desktop_workspace_tidy_up()}
                    </Button>,
                    headerTarget
                )}
            {tidy &&
                footerTarget &&
                createPortal(
                    <div className={styles.footer}>
                        <Button
                            color="danger"
                            fullWidth
                            isDisabled={!choices.length || !snapshot || failed || read.refreshing}
                            onPress={() => {
                                if (!snapshot) return;
                                confirmTidyWorktrees({
                                    root,
                                    project,
                                    projectId,
                                    choices,
                                    snapshot,
                                });
                            }}
                        >
                            {m.desktop_workspace_remove_worktree_count({ count: choices.length })}…
                        </Button>
                    </div>,
                    footerTarget
                )}
        </PlaceTransportProvider>
    );
}
