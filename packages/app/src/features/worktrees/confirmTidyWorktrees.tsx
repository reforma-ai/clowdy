import { Box } from '@clowdy/components/Box';
import { Card } from '@clowdy/components/Card';
import { ConfirmModalContent, openConfirmModal, openFormDialog } from '@clowdy/components/modals';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Broom } from '@clowdy/icons/14';
import { errorMessage } from '@clowdy/lib';
import { useEffect, useState } from 'react';

import { displayError } from '../../shared/i18nDaemon';
import { worktreeLabel } from '../agents/workspaceChoice';
import { gitFactsOf } from '../changes/gitFacts';
import { refreshFolderGit } from '../openWith';
import {
    affectedChats,
    chatPreviewChanged,
    readOriginRemoval,
    readRemoval,
    removeWorktree,
    runWorktreeRemoval,
} from './worktreeActions';
import { deleteBranchByDefault, removalPlan, removeHint } from './worktreeView';

import type { FolderId, Project, ProjectId, ProjectSnapshot, WorktreeInfo } from '@clowdy/protocol';
import type { RootStore } from '../../stores';
import type { OriginRemoval } from './worktreeActions';

export const keyOf = (folderId: FolderId, path: string) => JSON.stringify([folderId, path]);

export function eligible(row: WorktreeInfo, folderId: FolderId, snapshot: ProjectSnapshot) {
    if (
        row.main ||
        row.active ||
        row.missing ||
        (row.blocked && row.blocked !== 'chats') ||
        row.locked !== undefined ||
        row.changes !== 0 ||
        row.submodules ||
        row.merged !== true ||
        row.base === undefined
    )
        return false;
    try {
        return !affectedChats(row, snapshot, folderId).blocker;
    } catch {
        // A partial snapshot is not enough to judge whether every linked chat is stopped.
        return false;
    }
}

export function canRemove(row: WorktreeInfo): boolean {
    return !row.main && row.locked === undefined && removeHint(row) === undefined;
}

type TidyPreview = {
    folderId: FolderId;
    row: WorktreeInfo;
    safe: boolean;
    chats: ReturnType<typeof affectedChats>;
};

type TidySelection = { deleteBranches: boolean; origins: ReadonlyMap<string, OriginRemoval> };

/** The base branch must outlive its dependents' merge checks. Groups can share a Git repository,
 * so matching names across folder groups conservatively count as a dependency too. Unrelated ready rows
 * stay in input order. Names in different repositories may form an apparent cycle, so prefer dependencies in the same folder
 * if the cross-folder ordering stalls. If even that forms a cycle, keep the remaining input order and let the daemon check each row. */
function removalOrder(previews: readonly TidyPreview[], deleteBranches: boolean): readonly TidyPreview[] {
    if (!deleteBranches) return previews;
    const remaining = [...previews];
    const ordered: TidyPreview[] = [];
    const baseUses = new Map<string, number>();
    const localUses = new Map<string, number>();
    const countBase = ({ row, folderId }: TidyPreview, delta: number) => {
        if (!row.base) return;
        const localKey = keyOf(folderId, row.base);
        baseUses.set(row.base, (baseUses.get(row.base) ?? 0) + delta);
        localUses.set(localKey, (localUses.get(localKey) ?? 0) + delta);
    };
    for (const preview of previews) {
        countBase(preview, 1);
    }
    while (remaining.length) {
        let index = remaining.findIndex(
            ({ row }) => !row.branch || !deleteBranchByDefault(row) || !baseUses.get(row.branch)
        );
        if (index === -1) {
            index = remaining.findIndex(
                ({ row, folderId }) => !row.branch || !localUses.get(keyOf(folderId, row.branch))
            );
        }
        if (index === -1) return [...ordered, ...remaining];
        const [next] = remaining.splice(index, 1);
        countBase(next, -1);
        ordered.push(next);
    }
    return ordered;
}

/** Confirm the branch choice before handing off to the background operation. */
function TidyConfirmation({
    previews,
    readOrigins,
    onConfirm,
}: {
    previews: TidyPreview[];
    readOrigins?: () => Promise<Map<string, OriginRemoval>>;
    onConfirm: (selection: TidySelection) => void;
}) {
    const [deleteBranches, setDeleteBranches] = useState(true);
    const [deleteOrigins, setDeleteOrigins] = useState(false);
    const [origins, setOrigins] = useState<Map<string, OriginRemoval>>();
    useEffect(() => {
        if (!deleteOrigins || !readOrigins) return;
        let active = true;
        void readOrigins().then(result => {
            if (active) setOrigins(result);
        });
        return () => {
            active = false;
        };
    }, [deleteOrigins, readOrigins]);
    const label = m.desktop_workspace_remove_worktree_count({ count: previews.length });
    const warnings = [
        previews.some(({ row }) => !row.missing && (row.changes > 0 || row.submodules)) &&
            m.desktop_worktree_uncommitted_warning(),
        previews.some(({ row }) => removalPlan(row).stranded) && m.desktop_worktree_detached_warning(),
        previews.some(({ chats }) => chats.affected.some(chat => chat.archivedAt === undefined)) &&
            m.desktop_worktree_linked_archive(),
        previews.some(({ row, chats }) => row.active || chats.blocker) && m.desktop_worktree_skip_running(),
    ].filter(Boolean);
    return (
        <ConfirmModalContent
            title={`${label}?`}
            message={
                <Box gap="md">
                    {warnings.length > 0 && (
                        <Text color="secondary">
                            {warnings.join('. ')}
                            {warnings.length > 1 ? '.' : ''}
                        </Text>
                    )}
                    <Switch
                        size="sm"
                        isSelected={deleteBranches}
                        onChange={selected => {
                            setDeleteBranches(selected);
                            if (!selected) setDeleteOrigins(false);
                        }}
                    >
                        {m.desktop_worktree_delete_merged_branches()}
                    </Switch>
                    {readOrigins && deleteBranches && (
                        <Switch
                            size="sm"
                            isSelected={deleteOrigins}
                            onChange={selected => {
                                setOrigins(undefined);
                                setDeleteOrigins(selected);
                            }}
                        >
                            {m.desktop_worktree_remove_origin()}
                        </Switch>
                    )}
                    {deleteOrigins && (
                        <Box gap="xs">
                            <Text variant="sm" color="secondary">
                                {!origins
                                    ? m.desktop_workspace_checking_origin_branches()
                                    : origins.size
                                      ? m.desktop_workspace_only_the_origin_branches_listed_here_will_be_removed()
                                      : m.desktop_workspace_no_origin_branches_could_be_confirmed_for_deletion()}
                            </Text>
                            {previews.map(({ folderId, row }) => {
                                const key = keyOf(folderId, row.path);
                                const origin = origins?.get(key);
                                return (
                                    origin && (
                                        <Text key={key} variant="sm" wrap="anywhere">
                                            origin/{origin.expectedOrigin.branch} ({row.path})
                                        </Text>
                                    )
                                );
                            })}
                        </Box>
                    )}
                </Box>
            }
            confirmLabel={label}
            destructive
            initialFocus="cancel"
            isConfirmDisabled={deleteOrigins && !origins}
            onConfirm={() => onConfirm({ deleteBranches, origins: deleteOrigins && origins ? origins : new Map() })}
        />
    );
}

const active = new WeakMap<RootStore, Set<ProjectId>>();
const finished = new Set<(root: RootStore, projectId: ProjectId) => void>();

export function onTidyFinished(listener: (root: RootStore, projectId: ProjectId) => void): () => void {
    finished.add(listener);
    return () => void finished.delete(listener);
}

/** Confirm and remove the exact rows selected in the shared list. */
export function confirmTidyWorktrees({
    root,
    project,
    projectId,
    daemonId,
    choices,
    snapshot,
    onStart,
}: {
    root: RootStore;
    project: Project;
    projectId: ProjectId;
    /** The device whose list the rows were selected in. */
    daemonId: string;
    choices: { folderId: FolderId; row: WorktreeInfo; safe: boolean }[];
    snapshot: ProjectSnapshot;
    onStart?: () => void;
}) {
    let projects = active.get(root);
    if (!projects) {
        projects = new Set();
        active.set(root, projects);
    }
    const running = projects;
    if (running.has(projectId)) {
        toast.info({ message: m.desktop_workspace_worktree_cleanup_is_already_running() });
        return;
    }
    let previews: TidyPreview[];
    try {
        previews = choices.map(choice => ({
            ...choice,
            chats: affectedChats(choice.row, snapshot, choice.folderId),
        }));
    } catch (error) {
        toast.error({ message: errorMessage(error, "Couldn't read linked chats") });
        return;
    }
    const originCandidates = previews.filter(({ row }) => row.workspaceId && deleteBranchByDefault(row));
    const readOrigins =
        root.transportFor({ projectId, daemonId }).getWorktreeRemovalOptions && originCandidates.length
            ? async () => {
                  const origins = new Map<string, OriginRemoval>();
                  for (const { folderId, row, safe } of originCandidates) {
                      try {
                          const origin = await readOriginRemoval({ root, projectId, daemonId, folderId }, row, safe);
                          if (origin) origins.set(keyOf(folderId, row.path), origin);
                      } catch {
                          // Unavailable previews never become part of the confirmed origin list.
                      }
                  }
                  return origins;
              }
            : undefined;
    let accepted: TidySelection | undefined;
    const run = async ({ deleteBranches, origins }: TidySelection) => {
        const progress = toast.progress({
            title: m.desktop_workspace_removing_worktrees(),
            icon: Broom,
            total: previews.length,
        });
        try {
            let removed = 0;
            const errors: string[] = [];
            // An earlier selected worktree may archive a chat also linked to a later one.
            const archivedByThisAction = new Set<string>();
            for (const { folderId, row, safe, chats } of removalOrder(previews, deleteBranches)) {
                try {
                    const target = { root, projectId, daemonId, folderId, path: row.path, deferRefresh: true };
                    const read = await readRemoval(target, { worktree: row, chats });
                    if (read.forgotten) throw new Error(m.desktop_worktree_tidy_forgotten());
                    const expectedChats = chats.affected.map(chat =>
                        archivedByThisAction.has(chat.id) && chat.archivedAt === undefined
                            ? { ...chat, archivedAt: 1 }
                            : chat
                    );
                    if (read.drift.branch || read.drift.chats || chatPreviewChanged(expectedChats, read.chats.affected))
                        throw new Error(m.desktop_worktree_tidy_changed());
                    const origin = origins.get(keyOf(folderId, row.path));
                    if (safe) {
                        const result = await runWorktreeRemoval(
                            root,
                            {
                                type: 'workspace.remove',
                                projectId,
                                folderId,
                                path: row.path,
                                tidy: true,
                                ...(read.chats.affected.some(chat => chat.archivedAt === undefined) && {
                                    chatDisposition: 'archive',
                                    expectedChatIds: [...read.chats.ids],
                                }),
                                ...(deleteBranches && removalPlan(row).branch?.selected && { deleteBranch: true }),
                                ...origin,
                            },
                            daemonId
                        );
                        if (!result.ok) throw new Error(displayError(result.error));
                    } else {
                        await removeWorktree(
                            target,
                            read,
                            { deleteBranch: deleteBranches && deleteBranchByDefault(row), disposition: 'archive' },
                            origin
                        );
                    }
                    for (const chat of read.chats.affected) archivedByThisAction.add(chat.id);
                    removed++;
                } catch (error) {
                    errors.push(
                        `${worktreeLabel(row)} (${row.path}): ${errorMessage(error, m.common_unknown_error())}`
                    );
                } finally {
                    progress.update(removed + errors.length);
                }
            }
            const facts = gitFactsOf(root.transportFor({ projectId, daemonId }));
            for (const folder of project.folders) {
                refreshFolderGit(projectId, folder.id);
                facts.refreshFolder({ projectId, folderId: folder.id });
            }
            return { removed, errors };
        } finally {
            progress.close();
        }
    };
    openFormDialog({
        layer: 'confirm',
        role: 'alertdialog',
        closeButton: false,
        width: 380,
        component: (
            <TidyConfirmation
                previews={previews}
                readOrigins={readOrigins}
                onConfirm={selection => {
                    if (running.has(projectId)) {
                        toast.info({ message: m.desktop_workspace_worktree_cleanup_is_already_running() });
                        return;
                    }
                    running.add(projectId);
                    accepted = selection;
                }}
            />
        ),
        onClose: () => {
            if (accepted === undefined) return;
            const selection = accepted;
            onStart?.();
            // Let the confirmation close before starting the progress toast.
            queueMicrotask(() => {
                void run(selection)
                    .then(({ removed, errors }) => {
                        if (errors.length) {
                            toast.warning({
                                title: m.desktop_workspace_worktree_cleanup_finished(),
                                message: `${removed} removed, ${errors.length} refused or incomplete`,
                                timeout: 0,
                                action: {
                                    label: m.desktop_workspace_view_details(),
                                    onPress: () =>
                                        openConfirmModal({
                                            title: m.desktop_workspace_tidy_up_results(),
                                            message: (
                                                <Card gap="sm" size="sm">
                                                    {errors.map(error => (
                                                        <Text key={error} variant="sm" wrap="anywhere">
                                                            {error}
                                                        </Text>
                                                    ))}
                                                </Card>
                                            ),
                                            confirmLabel: 'OK',
                                            confirmColor: 'contrast',
                                            showCancel: false,
                                            onConfirm: () => {},
                                        }),
                                },
                            });
                        } else if (removed) {
                            toast.success({
                                message: m.desktop_worktree_removed_count({ count: removed }),
                            });
                        }
                    })
                    .catch(error => {
                        toast.error({ message: errorMessage(error, "Couldn't finish worktree cleanup"), timeout: 0 });
                    })
                    .finally(() => {
                        running.delete(projectId);
                        for (const listener of finished) listener(root, projectId);
                    });
            });
        },
    });
}
